/**
 * The model gateway: Dumbledore's one door to the free models, an OpenAI-compatible API.
 *
 *   POST /v1/chat/completions   {"model": "dumbledore/<role>", "messages": [...], "stream"?, "tools"?, "max_tokens"?,
 *                               "temperature"?}
 *   GET  /v1/models             the roles
 *   GET  /health                status, the routes version, where the budget is counted (no key needed; with the key,
 *                               also today's failed attempts per model and status)
 *
 * The agent asks for a ROLE (writer-L1/L2/L3, checker, care, summary), never a model. For each role the gateway
 * walks its pool, best first (routes.json, exported from agent/llm.py by `npm run gateway:routes`):
 *   books the free budget of the first model with room (budget.ts: one Upstash script for several models, the same
 *   keys and rules as the agent's direct path) → calls it → on an error or a broken contract, settles the booking and books
 *   the next model with room after it.
 * The first walk keeps every model within its hourly pace (so the best last all day); a model only over its pace is
 * asked, unpaced, when no other answered. A 429 pauses that model for everyone, or its whole provider when the limit is
 * the provider's account's (routes.json: the provider's shared limits); timeouts and 5xx seen from several networks
 * in a minute pause the model, then the provider (the direct path's rules, usage.py).
 *
 * Headers. All optional; a gateway or an agent that does not know one ignores it, so old and new work together:
 *   - x-deadline-ms: <ms>   how long the caller will wait. The walk stops in time to answer "busy" (code "deadline")
 *     before then; without it, twice the role's timeout (the agent's own wait before this header). A model has its
 *     role's timeout, or the time left if less, to send the reply's first line; after that its stream runs to the end.
 *   - x-caller: <hash>   the visitor's network (hashed): books that network's fair share of each daily limit, and
 *     counts which networks an outage is seen from.
 *   - x-exclude-model: provider/model[,…]   not these (a second opinion; a retry after a reply that broke off).
 *   - x-only-model: <name>   this registry model alone (measuring one model: the contract eval, per-model evals). A
 *     rejected reply comes back in the error's `dropped`, so the measurement keeps what the model wrote.
 *   - x-budget-share: 0.05–1   fill only this share of each model's free DAILY limits. Anything else is refused (400),
 *     never read as the full share. A request with the CI key gets CI_SHARE at most, whatever it sends.
 *   - x-contract-first-line: <regex>   the reply's first non-empty line must match (the agent's action header), read
 *     as the agent's guard reads a refusal: curly quotes made straight, leading list, quote and heading marks and
 *     Markdown emphasis dropped, any case. The stream is held until that line is in; a model that breaks it is
 *     dropped for the next one.
 *   - tools in the request: a tool call written out as text instead of made is a broken reply, and the next model is
 *     asked. A line of text before a real tool call is fine (as it is unstreamed); a start that may still become a call
 *     is held for it.
 * A stream that breaks off after it was passed on ends with an error event ({"error": {"code": "cut", …}}), which the
 * agent's client raises on: part of an answer is never taken for all of it. Only the request fields a chat needs go to
 * the provider (FORWARDED); the temperature is 0.3, as on the direct path, unless the request says otherwise.
 *
 * CPU (free plan: 10 ms a request): the request is parsed and its prompt serialised once, whatever the number of
 * models asked; a stream's first line is read, then every byte is passed on natively, and a native copy of the stream
 * (tee) is read whole at its end for the token count. Waiting on a model costs no CPU.
 */

import routes from "./routes.json";
import capabilities from "./capabilities.json";
import { type Booking, type Candidate, type Env, type Limits, type Model, failure, failures, refund, reserve, settle, storeStatus } from "./budget";

type Role = { max_tokens: number; effort: string; timeout: number; pool: string[] };
type Provider = { url: string; key: string; limits: Limits };
type Routes = {
  version: string; providers: Record<string, Provider>; models: Record<string, Model>; roles: Record<string, Role>;
  budget: { reasoning_headroom: Record<string, number> }; // by effort
};
type Tool = { function?: { name?: string } };
type ChatRequest = { model?: unknown; messages?: unknown; stream?: unknown; tools?: unknown; max_tokens?: unknown;
  max_completion_tokens?: unknown; temperature?: unknown; [field: string]: unknown };
type Usage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
type Used = { tokens: number; neurons: number };
type Dropped = { model: string; why: string; reply?: string };
type Options = { contract: RegExp | null; exclude: string[]; only: string; share: number; who: string; wait: number | null };

const R = routes as unknown as Routes;
// What each model was measured to do (npm run gateway:contracts, evals/gateway_contract_eval.py): a model that failed
// to make a real tool call, or to write the reply's required first line, is not asked for that again. A model not
// measured yet is asked (the gateway still checks every reply itself).
const CAN = capabilities as unknown as Record<string, { tools?: boolean; first_line?: boolean }>;
const ROLE_PREFIX = "dumbledore/";
const CI_SHARE = 0.4; // CI's part of each model's free daily limits at most (the CI key): the visitors keep the rest
const MIN_CALL_MS = 2000; // a model call needs at least this long (or its role's timeout, if shorter): with less left, stop walking
const ANSWER_BY_MS = 500; // answer this long before the caller's deadline (the reply still has to reach it)
const FIRST_LINE_MAX = 400; // characters: a first line longer than this is judged as it stands
const HOLD_FOR_CALL = 1000; // characters a start that may still become a tool call is held for one
const NONE_LEFT_MS = 60_000; // nothing could be booked for a caller: answer them "busy" this long without asking Upstash
const AT_ONCE = 8; // models one booking looks at: more would rarely save an Upstash command, and each costs CPU to write out
const TEMPERATURE = 0.3;
// The request fields passed on to the provider (the gateway sets the model, the token limit, the stream and the
// reasoning effort itself). Anything else a client sends stays here.
const FORWARDED = ["messages", "tools", "tool_choice", "parallel_tool_calls", "top_p", "stop", "seed"];
const CONTENT = /"content"\s*:\s*"[^"]/; // a stream line that carries text
const CALL = /"tool_calls"\s*:\s*\[\s*\{/; // a stream line that carries a real tool call
const OPENS = /^\s*(?:[{[<]|```)/; // a first line that opens a structure: maybe a tool call typed out over several lines

const encoder = new TextEncoder();
const noneLeft = new Map<string, number>(); // (role, caller, …) → until when; this isolate only, costs no Upstash command

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const error = (status: number, message: string) => json({ error: { message, type: "gateway" } }, status);

// ── contracts ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** A first line as the contract reads it, the way the agent's guard reads a refusal: curly quotes made straight,
 * Markdown emphasis dropped, then leading spaces and list, quote and heading marks. (The regex is matched in any case.) */
function normalise(line: string): string {
  return line
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[*_~`]+/g, "")
    .replace(/^(?:\s|[-+\u2022>#]|\d+[.)](?=\s))+/, "");
}

const keeps = (contract: RegExp, line: string) => contract.test(normalise(line));
const firstLine = (content: string) => content.trimStart().split("\n", 1)[0] ?? "";

/** A tool call written out as text instead of made: the reply names one of the request's own tools as a call. */
function toolCallAsText(content: string, tools: Tool[]): boolean {
  const text = content.trim().replace(/^```[\w-]*\s*/, ""); // in a code block or not
  if (!text) return false;
  if (/<\|?tool_call|<\|python_tag\|>|"tool_calls"\s*:/.test(text)) return true;
  return tools.some((t) => {
    const name = t.function?.name;
    if (!name) return false;
    const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^\\s*(${n}\\s*\\(|\\{\\s*"name"\\s*:\\s*"${n}")`).test(text);
  });
}

/** Is enough of a streamed reply in to judge it? Its first non-empty line has to be complete (leading blank lines are
 * skipped). With tools, a start that may still turn into a real call waits for one: a first line that breaks the
 * contract (text before a real call is accepted, as it is unstreamed) or that opens a structure (a call typed out over
 * several lines). A first line past FIRST_LINE_MAX characters, or HOLD_FOR_CALL of waiting, is judged as it stands.
 * With no contract and no tools there is nothing to check but that the reply is not empty. */
function enough(content: string, tools: boolean, contract: RegExp | null): boolean {
  const lead = content.trimStart();
  if (!tools && !contract) return lead.length > 0;
  const end = lead.indexOf("\n");
  if (end < 0) return lead.length >= FIRST_LINE_MAX;
  if (!tools) return true;
  const first = lead.slice(0, end);
  return lead.length >= HOLD_FOR_CALL || (!OPENS.test(first) && (!contract || keeps(contract, first)));
}

/** What breaks a reply's contract, as [why, status], or null when it keeps it (a real tool call keeps it whatever the
 * text: the agent runs the call). */
function broken(content: string, called: boolean, tools: Tool[] | null, contract: RegExp | null): [string, string] | null {
  if (called) return null;
  if (!content.trim()) return ["empty reply", "empty"];
  if (tools && toolCallAsText(content, tools)) return ["tool call written as text", "tool-as-text"];
  if (contract && !keeps(contract, firstLine(content))) return ["first line broke the contract", "contract"];
  return null;
}

// ── tokens ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Tokens in a text, as the agent counts them (llm.estimate_tokens): ~4 characters a token for English, each non-ASCII
 * character 1.5 (other scripts and emoji take 1–3 tokens a character). Counted on the request as sent, so the tools'
 * definitions count too. */
function estimateTokens(text: string): number {
  const other = text.length - text.replace(/[^\x00-\x7f]/g, "").length;
  return Math.ceil((text.length - other) / 4 + other * 1.5);
}

const neuronsFor = (m: Model, tokensIn: number, tokensOut: number) =>
  Math.round((tokensIn * (m.neurons[0] ?? 0) + tokensOut * (m.neurons[1] ?? 0)) / 1e6);

/** What a call used: the provider's own count when it gave one (Groq's cached prompt tokens are free against its
 * limits, as in router.py), else the prompt and what was written, estimated. */
function spent(m: Model, promptTokens: number, usage: Usage | null | undefined, written: string): Used {
  const tokensIn = usage?.prompt_tokens ?? 0, tokensOut = usage?.completion_tokens ?? 0;
  const total = usage?.total_tokens ?? tokensIn + tokensOut;
  if (total > 0) {
    const cached = m.provider === "groq" ? (usage?.prompt_tokens_details?.cached_tokens ?? 0) : 0;
    return { tokens: total - cached, neurons: neuronsFor(m, tokensIn || promptTokens, tokensOut) };
  }
  const out = estimateTokens(written);
  return { tokens: promptTokens + out, neurons: neuronsFor(m, promptTokens, out) };
}

/** The provider's count for the whole call, from a stream's text: the last chunk that carries one (Groq repeats its
 * totals, Gemini sends a running total, Cloudflare per-token counts and then the total: the last is the whole call). */
function usageIn(text: string): Usage | null {
  for (let at = text.lastIndexOf('"usage"'), looked = 0; at >= 0 && looked < 4; looked++) {
    const start = text.lastIndexOf("\n", at) + 1;
    const end = text.indexOf("\n", at);
    const line = text.slice(start, end < 0 ? text.length : end);
    try {
      const usage = (JSON.parse(line.slice(line.indexOf("{"))) as { usage?: Usage }).usage;
      if (usage && (typeof usage.total_tokens === "number" || typeof usage.completion_tokens === "number")) return usage;
    } catch { /* not a whole JSON line */ }
    at = start > 0 ? text.lastIndexOf('"usage"', start - 1) : -1;
  }
  return null;
}

// ── the provider's answer to a failed call ──────────────────────────────────────────────────────────────────────────
/** How long a failed call says to leave the model, or its whole provider, alone ({}: just skip it for this request). */
function pauseFor(status: number, text: string, retryAfter: string | null, limits: Limits): { model?: number; provider?: number } {
  if (status === 429) {
    const numbers = text.match(/Limit (\d+),.*?Requested (\d+)/);
    if (numbers && Number(numbers[2]) > Number(numbers[1])) return {}; // this request alone was too big for the model
    const daily = /per[ -]?day|daily/i.test(text); // "per day", OpenRouter's "free-models-per-day", "daily"
    const wait = text.match(/try again in (?:(\d+)h)?(?:(\d+)m)?([\d.]+)s/); // Groq says exactly when
    const after = Number(retryAfter);
    const seconds = wait ? Number(wait[1] ?? 0) * 3600 + Number(wait[2] ?? 0) * 60 + Math.floor(Number(wait[3])) + 1
      : !daily && retryAfter && Number.isFinite(after) ? after + 1 : daily ? 3600 : 60;
    // A limit of the provider's whole account (its shared pool in routes.json: OpenRouter's 50 a day, Cloudflare's
    // neurons, NVIDIA's requests a minute) stops every model of it: pause the provider (usage.account_wide).
    const shared = daily ? Boolean(limits.rpd || limits.neurons_day) : Boolean(limits.rpm);
    return shared ? { provider: seconds } : { model: seconds };
  }
  if (status === 401 || status === 403 || status === 404 || status === 410) return { model: 300 }; // a key or model problem: every caller would fail
  return {};
}

// ── one call ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** The request's own fields that go to the provider, serialised once (the prompt is most of the bytes, and every model
 * asked would otherwise serialise it again). */
function forwarded(req: ChatRequest): string {
  const out: Record<string, unknown> = {};
  const tools = Array.isArray(req.tools) && req.tools.length > 0;
  for (const field of FORWARDED) {
    if (req[field] !== undefined && (tools || !["tools", "tool_choice", "parallel_tool_calls"].includes(field))) out[field] = req[field];
  }
  const t = req.temperature;
  out.temperature = typeof t === "number" && t >= 0 && t <= 2 ? t : TEMPERATURE;
  return JSON.stringify(out);
}

/** Gemini 3 refuses a conversation whose tool calls carry no "thought signature" (HTTP 400). Ours never do: the client
 * drops them, and the call may be another model's. Google's documented value for such calls goes in their place. Until
 * 5 Dec 2026 every Gemini model failed each turn that had used a tool. Parsed only for Gemini, and only after a call. */
function signed(shared: string): string {
  const body = JSON.parse(shared) as { messages: { tool_calls?: Record<string, unknown>[] }[] };
  for (const message of body.messages) {
    for (const call of message.tool_calls ?? []) call.extra_content = { google: { thought_signature: "skip_thought_signature_validator" } };
  }
  return JSON.stringify(body);
}

function upstreamBody(shared: string, m: Model, role: Role, maxOut: number, stream: boolean): string {
  const own = JSON.stringify({
    ...m.extra,
    model: m.model,
    max_tokens: maxOut + (m.reasoning ? R.budget.reasoning_headroom[role.effort] : 0),
    stream,
    ...(m.reasoning ? { reasoning_effort: role.effort } : {}),
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  });
  const rest = m.provider === "gemini" && shared.includes('"tool_calls":[') ? signed(shared) : shared;
  return `${own.slice(0, -1)},${rest.slice(1)}`;
}

function providerUrl(env: Env, provider: Provider): string {
  return provider.url.replace("{CF_ACCOUNT_ID}", env.CF_ACCOUNT_ID ?? "").replace(/\/$/, "") + "/chat/completions";
}

type Held = { chunks: Uint8Array[]; text: string; content: string; calling: boolean; done: boolean; failed: boolean };

/** Reads a stream until enough of the reply is in to judge it, keeping every byte to pass on. Most chunks before the
 * first line are hidden reasoning (no text, no tool call): they are kept unparsed. CPU is the free plan's limit, and
 * parsing every reasoning chunk cost more than everything else together. */
async function hold(reader: ReadableStreamDefaultReader<Uint8Array>, tools: boolean, contract: RegExp | null): Promise<Held> {
  const h: Held = { chunks: [], text: "", content: "", calling: false, done: false, failed: false };
  const decoder = new TextDecoder();
  let from = 0; // where the next line not yet looked at starts in h.text
  while (!h.calling && !enough(h.content, tools, contract)) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      h.failed = true; // timed out, or the provider broke off
      break;
    }
    if (chunk.done) {
      h.done = true;
      break;
    }
    h.chunks.push(chunk.value);
    h.text += decoder.decode(chunk.value, { stream: true });
    for (let end = h.text.indexOf("\n", from); end >= 0; end = h.text.indexOf("\n", from)) {
      const line = h.text.slice(from, end);
      from = end + 1;
      if (!line.startsWith("data:") || !(CONTENT.test(line) || CALL.test(line))) continue;
      try {
        const delta = (JSON.parse(line.slice(5)) as { choices?: { delta?: { content?: unknown; tool_calls?: unknown[] } }[] }).choices?.[0]?.delta;
        if (typeof delta?.content === "string") h.content += delta.content;
        if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length) h.calling = true;
      } catch { /* a partial or provider-specific line: not content */ }
    }
  }
  return h;
}

/** Passes the held bytes on, then the rest of the stream natively (a JavaScript loop over every chunk was most of the
 * CPU: median 11 ms against the free plan's 10, 27 Nov). If the provider breaks off, the stream ends with an error
 * event: the agent's client raises on it, so part of an answer is never taken for all of it. */
async function relay(held: Uint8Array[], rest: ReadableStream<Uint8Array> | null, writable: WritableStream<Uint8Array>, model: string): Promise<void> {
  let writer = writable.getWriter();
  try {
    for (const chunk of held) await writer.write(chunk);
    if (rest) {
      writer.releaseLock();
      const broke = await rest.pipeTo(writable, { preventClose: true, preventAbort: true }).then(() => false, () => true);
      writer = writable.getWriter();
      if (broke) {
        const event = { error: { message: `${model} broke off mid-answer`, type: "gateway", code: "cut", model } };
        await writer.write(encoder.encode(`\n\ndata: ${JSON.stringify(event)}\n\n`)); // after any half-sent line
      }
    }
    await writer.close();
  } catch { /* the caller went away: there is no one to tell */ }
}

type Attempt = {
  name: string; m: Model; url: string; key: string; role: Role; roleName: string; requested: unknown; booking: Booking;
  body: string; stream: boolean; tools: Tool[] | null; promptTokens: number; tried: string[]; deadline: number; o: Options;
};

/** One model asked: its answer (a Response for the caller), or why it was dropped for the next model. */
async function attempt(a: Attempt, env: Env, ctx: ExecutionContext): Promise<Response | Dropped> {
  const { m, o } = a;
  const label = `${m.provider}/${m.model}`;
  // What a dropped attempt leaves behind: the booking given back (the provider produced no answer) or settled to what
  // was used (it answered, and the gateway refused the answer: the provider counted it), one count per model and
  // status, and the outage and pause rules (budget.ts). An outage is a failure any request could hit.
  const drop = (why: string, status: string, used: Used | null, x: { outage?: boolean; pause?: { model?: number; provider?: number }; reply?: string } = {}): Dropped => {
    ctx.waitUntil(used ? settle(env, a.booking, used.tokens, used.neurons) : refund(env, a.booking));
    ctx.waitUntil(failure(env, m, `${a.name}:${status}`, { network: x.outage ? o.who || "unknown" : "", ...x.pause }));
    console.log(`[gateway] ${a.roleName} ${a.name}: ${why}`);
    return { model: label, why, ...(o.only && x.reply ? { reply: x.reply.slice(0, 600) } : {}) };
  };

  // The model's time to its first line: its role's timeout, or the time left if less. A timeout is the model's fault
  // (and counts towards an outage) only when it had the whole of its role's timeout.
  const own = a.role.timeout * 1000;
  const limit = Math.max(0, Math.min(own, a.deadline - Date.now()));
  const late = limit < own ? "out of time" : "timeout";
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, limit);
  const timeout = () => drop(`${late} (no first line in ${limit} ms)`, "timeout", null, { outage: limit >= own });

  let res: Response;
  try {
    res = await fetch(a.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${a.key}` },
      body: a.body,
      signal: abort.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    return timedOut ? timeout() : drop(`unreachable (${(err as Error).name})`, "unreachable", null, { outage: true });
  }
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 400);
    clearTimeout(timer);
    return drop(`HTTP ${res.status} ${text.slice(0, 160).replace(/\s+/g, " ")}`, String(res.status), null,
      { outage: res.status >= 500, pause: pauseFor(res.status, text, res.headers.get("retry-after"), R.providers[m.provider].limits) });
  }
  const meta = { "x-dumbledore-model": label, "x-dumbledore-tried": a.tried.join(","), "x-dumbledore-role": a.roleName, "x-dumbledore-routes": R.version };

  if (!a.stream) {
    type Reply = { choices?: { message?: { content?: unknown; tool_calls?: unknown[] } }[]; usage?: Usage; error?: unknown };
    let data: Reply | null;
    try {
      data = (await res.json()) as Reply | null;
    } catch {
      clearTimeout(timer);
      return timedOut ? timeout() : drop("the reply is not JSON", "not-json", null, { outage: true });
    }
    clearTimeout(timer);
    if (!data || typeof data !== "object" || (data.error && !data.choices)) {
      return drop("the provider answered with an error", "error-body", null, { outage: true });
    }
    const message = data.choices?.[0]?.message ?? {};
    const content = typeof message.content === "string" ? message.content : "";
    const called = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    const used = spent(m, a.promptTokens, data.usage, content);
    const bad = broken(content, called, a.tools, o.contract);
    if (bad) return drop(bad[0], bad[1], used, { reply: content });
    ctx.waitUntil(settle(env, a.booking, used.tokens, used.neurons));
    return json({ ...data, model: a.requested }, 200, meta);
  }

  // A stream: held until enough of the reply is in to judge it (enough), then passed on whole.
  if (!res.body) {
    clearTimeout(timer);
    return drop("an empty stream", "empty", null, { outage: true });
  }
  const reader = res.body.getReader();
  const held = await hold(reader, Boolean(a.tools), o.contract);
  clearTimeout(timer); // from here the stream runs to its end, however long the answer
  if (held.failed) {
    reader.cancel().catch(() => {});
    if (timedOut) return timeout();
    // Broke off before its first line: spent if anything was written, given back if not (as the direct path does).
    return drop("broke off before its first line", "cut", held.content.trim() ? spent(m, a.promptTokens, null, held.content) : null,
      { outage: true, reply: held.content });
  }
  const used = () => spent(m, a.promptTokens, usageIn(held.text), held.content);
  const bad = broken(held.content, held.calling, a.tools, o.contract);
  if (bad) {
    reader.cancel().catch(() => {});
    return drop(bad[0], bad[1], used(), { reply: held.content });
  }

  reader.releaseLock();
  const { readable, writable } = new IdentityTransformStream();
  let rest: ReadableStream<Uint8Array> | null = null;
  if (held.done) {
    ctx.waitUntil((async () => { const u = used(); await settle(env, a.booking, u.tokens, u.neurons); })());
  } else {
    // A native copy of the rest, read whole at the end for the provider's token count. If the provider breaks off, the
    // tokens were spent: the booking stays at its estimate, and the break is counted.
    const [toCaller, toMeter] = res.body.tee();
    rest = toCaller;
    ctx.waitUntil(new Response(toMeter).text().then(
      async (text) => {
        const usage = usageIn(text);
        const u = spent(m, a.promptTokens, usage, "");
        if (usage) await settle(env, a.booking, u.tokens, u.neurons);
      },
      () => failure(env, m, `${a.name}:cut`, { network: o.who || "unknown" }),
    ));
  }
  ctx.waitUntil(relay(held.chunks, rest, writable, label));
  return new Response(readable, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", ...meta } });
}

// ── one request: the role's pool, walked ────────────────────────────────────────────────────────────────────────────
function busy(roleName: string, code: string, tried: string[], dropped: Dropped[]): Response {
  // code "minute": a model's per-minute budget was full, so asking again when the minute turns can succeed (the agent
  // waits for it, as its direct path does); "busy": nothing will free up within a minute; "deadline": no model
  // answered in the time the caller has.
  const wait = Math.ceil(60 - (Date.now() / 1000) % 60);
  const why = code === "deadline" ? "no model answered in the time the caller has" : "every model is busy or out of free budget right now";
  return json({ error: {
    message: `${roleName}: ${why}.${tried.length ? ` Tried: ${tried.join(", ")}` : ""}`, type: "gateway", code, dropped,
  } }, 503, code === "minute" ? { "retry-after": String(wait) } : {});
}

async function handle(req: ChatRequest, env: Env, ctx: ExecutionContext, o: Options, started: number): Promise<Response> {
  const roleName = typeof req.model === "string" && req.model.startsWith(ROLE_PREFIX) ? req.model.slice(ROLE_PREFIX.length) : "";
  const role = Object.hasOwn(R.roles, roleName) ? R.roles[roleName] : undefined;
  if (!role) return error(400, `Unknown role "${req.model}". Ask for one of: ${Object.keys(R.roles).map((r) => ROLE_PREFIX + r).join(", ")}`);
  if (!Array.isArray(req.messages) || !req.messages.length) return error(400, "messages must be a list of messages");
  if (o.only && !Object.hasOwn(R.models, o.only)) return error(400, `x-only-model: "${o.only}" is not a model in routes.json`);
  const tools = Array.isArray(req.tools) && req.tools.length ? (req.tools as Tool[]) : null;
  const stream = req.stream === true;
  const asked = Number(req.max_tokens ?? req.max_completion_tokens);
  // One limit goes upstream, as max_tokens (LangChain sends max_completion_tokens, older clients max_tokens; sending
  // both made Gemini refuse every call with HTTP 400, "cannot both be set", 27 Nov), never above the role's.
  const maxOut = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), role.max_tokens) : role.max_tokens;
  const shared = forwarded(req);
  const promptTokens = estimateTokens(shared);
  const deadline = started + (o.wait ?? role.timeout * 2000) - ANSWER_BY_MS;

  const exhausted = [roleName, o.who, o.share, o.only, o.exclude.join(",")].join("|");
  if (o.who && (noneLeft.get(exhausted) ?? 0) > Date.now()) return busy(roleName, "busy", [], []);
  const tried: string[] = [];
  const dropped: Dropped[] = [];
  const overPace: string[] = []; // only over their hourly pace: asked, unpaced, if no other model answers
  let minuteLimited = false; // some model was only out of this minute's budget: worth asking again next minute
  let refused = false, outOfTime = false;
  const pool = o.only ? [o.only] : role.pool; // only: one model measured on its own

  walk: for (const paced of [true, false]) {
    let left: (Candidate & { name: string; provider: Provider; key: string })[] = []; // this pass's models, best first
    for (const name of paced ? pool : overPace) {
      const m = R.models[name];
      const provider = R.providers[m.provider];
      const key = provider && env[provider.key];
      if (!key) continue; // no key for this provider here
      if (o.exclude.includes(`${m.provider}/${m.model}`)) continue; // a second opinion: a different model
      if (!o.only && tools && CAN[name]?.tools === false) continue; // measured: it does not make real tool calls
      if (!o.only && o.contract && CAN[name]?.first_line === false) continue; // measured: it skips the required first line
      const tokens = promptTokens + maxOut + (m.reasoning ? R.budget.reasoning_headroom[role.effort] : 0);
      if (tokens > Math.min(m.context, m.tpm || m.context)) continue; // the prompt does not fit this model (llm.fits)
      left.push({ name, m, provider, key, limits: provider.limits, tokens, neurons: neuronsFor(m, promptTokens, maxOut) });
    }
    while (left.length) {
      // A role whose models get less than MIN_CALL_MS to answer needs only that: the care check (1.2 s a model, 2.4 s in
      // all) was answered "busy" before any model was asked, and a visitor in distress got a plain line (5 Dec 2026).
      if (deadline - Date.now() < Math.min(MIN_CALL_MS, role.timeout * 1000)) {
        outOfTime = true;
        break walk;
      }
      const next = left.slice(0, AT_ONCE);
      const { booking, why } = await reserve(env, next, paced, o.who, o.share);
      why.forEach((what, i) => { // the models passed over
        refused = true;
        if (what === "hour" && paced) overPace.push(next[i].name);
        minuteLimited ||= what === "minute";
      });
      left = left.slice(booking ? why.length + 1 : next.length);
      if (!booking) continue;
      const { name, m, provider, key } = next[why.length];
      tried.push(name);
      const answer = await attempt({
        name, m, url: providerUrl(env, provider), key, role, roleName, requested: req.model, booking,
        body: upstreamBody(shared, m, role, maxOut, stream), stream, tools, promptTokens, tried, deadline, o,
      }, env, ctx);
      if (answer instanceof Response) return answer;
      dropped.push(answer);
    }
  }
  if (o.who && refused && !tried.length && !minuteLimited && !outOfTime) {
    if (noneLeft.size > 5000) noneLeft.clear();
    noneLeft.set(exhausted, Date.now() + NONE_LEFT_MS); // every model was used up or paused a moment ago
  }
  return busy(roleName, outOfTime ? "deadline" : minuteLimited ? "minute" : "busy", tried, dropped);
}

// ── the door ────────────────────────────────────────────────────────────────────────────────────────────────────────
const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

/** Which key the request carries: the site's, CI's, or none. Compared in constant time (equal-length hashes,
 * crypto.subtle.timingSafeEqual), as the analytics Worker does. */
async function keyOf(request: Request, env: Env): Promise<"site" | "ci" | null> {
  const auth = request.headers.get("authorization") ?? "";
  const given = await digest(auth.startsWith("Bearer ") ? auth.slice(7) : "");
  for (const [who, key] of [["site", env.GATEWAY_KEY], ["ci", env.GATEWAY_CI_KEY]] as const) {
    if (key && crypto.subtle.timingSafeEqual(given, await digest(key))) return who;
  }
  return null;
}

/** x-budget-share: a number above 0 and at most 1 (raised to 0.05); absent: the full share; anything else: null. */
function shareOf(value: string | null): number | null {
  if (value === null) return 1;
  const n = Number(value);
  return value.trim() && Number.isFinite(n) && n > 0 && n <= 1 ? Math.max(0.05, n) : null;
}

async function health(env: Env, keyed: boolean): Promise<Response> {
  const store = storeStatus(env);
  return json({
    status: store.failing ? "degraded" : "ok",
    routes: R.version,
    ...store,
    ...(keyed ? { failures: await failures(env) } : {}), // counts per "<model>:<status>" today; never a word of a request
  }, 200, { "cache-control": "no-store" });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    const key = await keyOf(request, env);
    if (url.pathname === "/health") return health(env, key !== null);
    if (!key) return error(401, "unauthorized");
    if (request.method === "GET" && url.pathname === "/v1/models") {
      return json({ object: "list", data: Object.keys(R.roles).map((r) => ({ id: ROLE_PREFIX + r, object: "model", owned_by: "dumbledore" })) });
    }
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") return error(404, "not found");
    let body: ChatRequest;
    try {
      body = (await request.json()) as ChatRequest;
    } catch {
      return error(400, "the body must be JSON");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "the body must be a JSON object");
    const h = request.headers;
    let contract: RegExp | null = null;
    if (h.get("x-contract-first-line")) {
      try { contract = new RegExp(h.get("x-contract-first-line")!, "i"); } catch { return error(400, "x-contract-first-line is not a valid regex"); }
    }
    const share = shareOf(h.get("x-budget-share"));
    if (share === null) return error(400, "x-budget-share must be a number above 0 and at most 1");
    const wait = h.get("x-deadline-ms");
    if (wait !== null && !/^\d{1,7}$/.test(wait.trim())) return error(400, "x-deadline-ms must be a whole number of milliseconds");
    const caller = h.get("x-caller") ?? "";
    const o: Options = {
      contract,
      exclude: (h.get("x-exclude-model") ?? "").split(",").map((x) => x.trim()).filter(Boolean),
      only: h.get("x-only-model") ?? "",
      share: key === "ci" ? Math.min(share, CI_SHARE) : share,
      who: /^[\w-]{1,64}$/.test(caller) ? caller : "", // part of Redis keys: a hash, nothing else
      wait: wait === null ? null : Number(wait),
    };
    try {
      return await handle(body, env, ctx, o, started);
    } catch (err) {
      console.log(`[gateway] failed: ${(err as Error)?.stack ?? err}`);
      return error(500, "the gateway failed");
    }
  },
} satisfies ExportedHandler<Env>;
