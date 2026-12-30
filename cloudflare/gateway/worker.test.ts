/**
 * The gateway, offline (npm run gateway:test): no network, no key, no quota. Upstash and the providers are stand-ins
 * answering through a mocked fetch, and the Upstash stand-in runs each script's memory twin (budget.ts), so what is
 * checked is the gateway's own logic: the keys, booking and its refund or settling, the first-line contract, the
 * deadline, a stream that breaks off, the outage and pause rules, and Upstash failing.
 */

import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import routes from "./routes.json";
import { ADJUST, FAILED, Memory, PAUSE, RESERVE, type Script, isolate } from "./budget";
import worker from "./worker";

// What the Workers runtime has and Node does not.
Object.assign(globalThis, { IdentityTransformStream: TransformStream });
Object.assign(crypto.subtle, {
  timingSafeEqual: (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && timingSafeEqual(a, b),
});

const UPSTASH = "https://upstash.test";
const SITE_KEY = "site-key", CI_KEY = "ci-key";
const env = {
  GATEWAY_KEY: SITE_KEY, GATEWAY_CI_KEY: CI_KEY, UPSTASH_REDIS_REST_URL: UPSTASH, UPSTASH_REDIS_REST_TOKEN: "token",
  GROQ_API_KEY: "groq", GOOGLE_GENERATIVE_AI_API_KEY: "google", NVIDIA_API_KEY: "nvidia", OPENROUTER_API_KEY: "openrouter",
};
// The agent's reply contract, as agent/loop.py sends it (REPLY_START): the BRIEF line, the refusal, or the care mark.
const REPLY_START = String.raw`^[\s*_]*BRIEF:.*\|[\s*_]*SHOW:|^[\s*_\"]*I'll\ have\ to\ pass\ on\ that\ one:\ I\ only\ an|^[\s*_]*CARE[\s*_.]*$`;
const SEARCH = { type: "function", function: { name: "search_site", parameters: { type: "object", properties: {} } } };
const R = routes as unknown as { version: string; roles: Record<string, { timeout: number; max_tokens: number; pool: string[] }>; models: Record<string, { provider: string; model: string }> };
const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const today = () => new Date().toISOString().slice(0, 10);
const minute = () => Math.floor(Date.now() / 60_000);
const label = (name: string) => `${R.models[name].provider}/${R.models[name].model}`;

// ── the stand-ins ───────────────────────────────────────────────────────────────────────────────────────────────────
type Answer = (signal: AbortSignal) => Response | Promise<Response>;
let upstash: Memory; // the Upstash stand-in's data
let upstashDown: boolean;
let commands: (string | number)[][]; // what was sent to Upstash
let answers: Answer[]; // the providers' next answers, in order
let asked: { url: string; body: Record<string, unknown> }[]; // what the providers were sent
const SCRIPTS: Script[] = [RESERVE, ADJUST, PAUSE, FAILED];

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const body = JSON.parse(String(init?.body));
  if (url.startsWith(UPSTASH)) {
    if (upstashDown) return new Response("unavailable", { status: 503 });
    commands.push(body);
    if (body[0] === "EVAL") {
      const script = SCRIPTS.find((s) => s.lua === body[1]);
      assert.ok(script, "an unknown script was sent to Upstash");
      const n = Number(body[2]);
      return Response.json({ result: script.run(upstash, body.slice(3, 3 + n).map(String), body.slice(3 + n).map(String)) });
    }
    if (body[0] === "HGETALL") return Response.json({ result: Object.entries(upstash.hgetall(body[1])).flat().map(String) });
    return Response.json({ error: `the stand-in does not know ${body[0]}` }, { status: 400 });
  }
  asked.push({ url, body });
  const next = answers.shift();
  return next ? next(init!.signal!) : new Response("nothing scripted", { status: 500 });
}) as typeof fetch;

/** A provider's stream: strings are text deltas, objects whole chunks. gap: ms before each chunk; breakAfter: the
 * connection drops before that chunk. Aborting the call's signal errors the stream, as a real fetch does. */
function sse(signal: AbortSignal, parts: (string | object)[], o: { gap?: number; breakAfter?: number } = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      signal.addEventListener("abort", () => { try { controller.error(new DOMException("aborted", "AbortError")); } catch { /* closed */ } });
      try {
        for (let i = 0; i < parts.length; i++) {
          if (o.gap) await sleep(o.gap);
          if (signal.aborted) return;
          if (o.breakAfter === i) return controller.error(new Error("connection reset"));
          const p = parts[i];
          controller.enqueue(enc.encode(`data: ${JSON.stringify(typeof p === "string" ? { choices: [{ delta: { content: p } }] } : p)}\n\n`));
        }
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
      } catch { /* the gateway stopped reading */ }
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const reply = (content: string, usage = { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 }) =>
  Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage });
const toolCall = { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "search_site", arguments: "{}" } }] } }] };
const usageChunk = (total: number) => ({ choices: [], usage: { prompt_tokens: total - 20, completion_tokens: 20, total_tokens: total } });

/** A slow provider: answers after `ms`, unless the call is aborted first. */
const slow = (ms: number, answer: Answer): Answer => (signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(answer(signal)), ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("aborted", "AbortError")); });
});

async function call(path: string, init: RequestInit & { key?: string | null } = {}) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} };
  const headers = new Headers(init.headers);
  if (init.key !== null) headers.set("authorization", `Bearer ${init.key ?? SITE_KEY}`);
  const res = await worker.fetch(new Request(`https://gateway.test${path}`, { ...init, headers }), env, ctx);
  const text = await res.text();
  await Promise.all(pending);
  return { res, text, json: () => JSON.parse(text) };
}

const chat = (body: Record<string, unknown>, headers: Record<string, string> = {}, key?: string) =>
  call("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "dumbledore/writer-L1", messages: [{ role: "user", content: "Hi" }], ...body }), headers, key });

const bookings = () => commands.filter((c) => c[0] === "EVAL" && c[1] === RESERVE.lua);

/** The limit the last booking of `key`, for one model alone, was made against (from what was sent to Upstash). */
function bookedLimit(key: string): number {
  const command = bookings().at(-1)!;
  const keys = command.slice(3, 3 + Number(command[2])).map(String);
  const i = keys.indexOf(key) - 2; // after the two pause flags; the arguments begin with the number of counters
  assert.ok(i >= 0, `${key} was not booked`);
  return Number(command[3 + keys.length + 1 + i * 3 + 1]);
}

beforeEach(() => {
  upstash = new Memory();
  upstashDown = false;
  commands = [];
  answers = [];
  asked = [];
  Object.assign(isolate, { memory: new Memory(), failingSince: 0, retryAt: 0, lastError: "" });
});

// ── the door ────────────────────────────────────────────────────────────────────────────────────────────────────────
test("a request without the key, or with a wrong one, is refused; /health needs none and shows the routes version", async () => {
  assert.equal((await chat({}, {}, "wrong")).res.status, 401);
  assert.equal((await call("/v1/models", { key: null })).res.status, 401);
  const open = await call("/health", { key: null });
  assert.equal(open.res.status, 200);
  assert.equal(open.json().routes, R.version);
  assert.equal(open.json().status, "ok");
  assert.equal(open.json().failures, undefined); // the counts are for the key holder only
  assert.equal(asked.length, 0);
});

test("x-budget-share is read strictly: anything but a number above 0 and at most 1 is refused, not the full share", async () => {
  for (const bad of ["abc", "0", "-1", "1.5", ""]) assert.equal((await chat({}, { "x-budget-share": bad })).res.status, 400, bad);
  assert.equal((await chat({}, { "x-deadline-ms": "soon" })).res.status, 400);
  assert.equal((await chat({}, { "x-contract-first-line": "(" })).res.status, 400);
  assert.equal((await chat({}, { "x-only-model": "no-such-model" })).res.status, 400);
  assert.equal(asked.length, 0);
});

test("the CI key gets CI's share of each daily limit whatever it asks for; the site key gets what it asks for", async () => {
  const key = `use:${label("groq-20b")}:req:${today()}`;
  answers = [() => reply("Hello")];
  await chat({}, { "x-only-model": "groq-20b", "x-budget-share": "1" }, CI_KEY);
  assert.equal(bookedLimit(key), 400); // 40% of 1,000 a day
  answers = [() => reply("Hello")];
  await chat({}, { "x-only-model": "groq-20b", "x-budget-share": "0.5" });
  assert.equal(bookedLimit(key), 500);
});

test("a visitor's network books its fair share and the hourly pace, in the direct path's own counters", async () => {
  answers = [() => reply("Hello")];
  await chat({}, { "x-only-model": "groq-20b", "x-caller": "net1" });
  assert.equal(bookedLimit(`use:${label("groq-20b")}:req:${today()}:net1`), 100); // 10% of 1,000
  assert.equal(bookedLimit(`use:${label("groq-20b")}:req:h${Math.floor(Date.now() / 3_600_000)}`), 125); // 1,000 / 24 × 3
});

test("only the fields a chat needs reach the provider; temperature 0.3; one token limit, never above the role's", async () => {
  answers = [() => reply("Hello")];
  await chat({ foo: 1, user: "someone", logprobs: true, max_completion_tokens: 9999, max_tokens: 9999 }, { "x-only-model": "nv-nemotron-lightning" });
  const sent = asked[0].body;
  for (const field of ["foo", "user", "logprobs", "max_completion_tokens"]) assert.equal(sent[field], undefined, field);
  assert.equal(sent.temperature, 0.3);
  assert.equal(sent.max_tokens, R.roles["writer-L1"].max_tokens);
  assert.deepEqual(sent.messages, [{ role: "user", content: "Hi" }]);
});

test("Gemini gets a signature on earlier tool calls (it refuses the turn without one); nobody else does", async () => {
  const call = { id: "c1", type: "function", function: { name: "search_site", arguments: "{}" } };
  const turn = [{ role: "user", content: "Hi" }, { role: "assistant", content: "", tool_calls: [call] }, { role: "tool", tool_call_id: "c1", content: "x" }];
  answers = [() => reply("Hello"), () => reply("Hello")];
  await chat({ messages: turn, tools: [SEARCH] }, { "x-only-model": "gemini-lite-3.5" });
  await chat({ messages: turn, tools: [SEARCH] }, { "x-only-model": "groq-20b" });
  const sent = asked.map((a) => (a.body.messages as { tool_calls: object[] }[])[1].tool_calls[0]);
  assert.deepEqual(sent[0], { ...call, extra_content: { google: { thought_signature: "skip_thought_signature_validator" } } });
  assert.deepEqual(sent[1], call);
});

// ── booking ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test("a provider error gives the booking back; the next model answers and its call is settled to the real count", async () => {
  answers = [() => new Response("overloaded", { status: 500 }), () => reply("Hello", { prompt_tokens: 80, completion_tokens: 3, total_tokens: 83 })];
  const { res, json } = await chat({});
  assert.equal(res.status, 200);
  assert.equal(json().choices[0].message.content, "Hello");
  const [first, second] = asked.map((a) => a.body.model as string);
  assert.notEqual(first, second);
  const firstName = Object.keys(R.models).find((n) => R.models[n].model === first)!;
  const secondName = Object.keys(R.models).find((n) => R.models[n].model === second)!;
  assert.equal(upstash.get(`use:${label(firstName)}:req:${minute()}`), 0); // refunded
  assert.equal(upstash.get(`use:${label(secondName)}:req:${minute()}`), 1);
  assert.equal(upstash.get(`use:${label(secondName)}:tok:${minute()}`), 83); // settled to the provider's count
  assert.equal(res.headers.get("x-dumbledore-model"), label(secondName));
});

// Upstash's free plan bills every command: asking for each model on its own used up December 2026's by the 30th.
test("one booking finds the first model with room, however many before it are full or paused", async () => {
  const [first, second, third] = R.roles["writer-L1"].pool.filter((n) => ["groq", "gemini", "nvidia", "openrouter"].includes(R.models[n].provider));
  upstash.setex(`paused:${label(first)}`, 60);
  upstash.incrby(`use:${label(second)}:req:${today()}`, 1_000_000); // its day is used up
  answers = [() => reply("Hello")];
  const { res } = await chat({});
  assert.equal(res.headers.get("x-dumbledore-model"), label(third));
  assert.equal(bookings().length, 1);
  assert.equal(upstash.get(`use:${label(first)}:req:${minute()}`), 0); // nothing is booked on the models passed over
  assert.equal(upstash.get(`use:${label(third)}:req:${minute()}`), 1);
});

test("no model is left out when a whole booking's worth of them is paused", async () => {
  const pool = R.roles["writer-L1"].pool.filter((n) => ["groq", "gemini", "nvidia", "openrouter"].includes(R.models[n].provider));
  for (const name of pool.slice(0, 8)) upstash.setex(`paused:${label(name)}`, 60);
  answers = [() => reply("Hello")];
  const { res } = await chat({});
  assert.equal(res.headers.get("x-dumbledore-model"), label(pool[8]));
  assert.equal(bookings().length, 2);
});

test("a model only over its hourly pace is asked last, not left out", async () => {
  const only = "groq-20b", others = Object.values(R.models).map((m) => `${m.provider}/${m.model}`).filter((l) => l !== label(only));
  upstash.incrby(`use:${label(only)}:req:h${Math.floor(Date.now() / 3_600_000)}`, 125); // its pace for this hour
  answers = [() => reply("Hello")];
  const { res } = await chat({}, { "x-exclude-model": others.join(",") });
  assert.equal(res.headers.get("x-dumbledore-model"), label(only));
  assert.equal(bookings().length, 2); // the paced pass, then the unpaced one
});

test("a reply the gateway refuses was still answered by the provider: settled, not refunded", async () => {
  answers = [() => reply("Sure! He is great.")];
  const { res } = await chat({}, { "x-only-model": "groq-20b", "x-contract-first-line": REPLY_START });
  assert.equal(res.status, 503);
  assert.equal(upstash.get(`use:${label("groq-20b")}:req:${minute()}`), 1);
  assert.equal(upstash.get(`use:${label("groq-20b")}:tok:${minute()}`), 50);
});

test("a 200 that is not JSON, or an error in a 200, is a failed call like any other: the next model answers", async () => {
  answers = [() => new Response("<html>oops</html>"), () => Response.json({ error: { message: "bad" } }), () => reply("BRIEF: x | SHOW: stay\nHi")];
  const { res } = await chat({});
  assert.equal(res.status, 200);
  assert.equal(asked.length, 3);
});

// ── the first-line contract ─────────────────────────────────────────────────────────────────────────────────────────
for (const [what, start] of [
  ["blank lines before the BRIEF line", "\n\nBRIEF: hiring | SHOW: stay\n"],
  ["Markdown emphasis on the BRIEF line", "**BRIEF:** hiring | **SHOW:** stay\n"],
  ["a curly apostrophe in the refusal", "I\u2019ll have to pass on that one: I only answer questions about Rishabh's work.\n"],
  ["a list marker before the refusal", "- I'll have to pass on that one: I only answer questions about Rishabh's work.\n"],
  ["the refusal in another case", "i'll HAVE to pass on that one: i only answer questions about Rishabh's work.\n"],
] as const) {
  test(`a streamed reply that keeps the contract is passed on whole: ${what}`, async () => {
    answers = [(signal) => sse(signal, [start, "He builds agents."])];
    const { res, text } = await chat({ stream: true }, { "x-contract-first-line": REPLY_START });
    assert.equal(res.status, 200);
    assert.equal(asked.length, 1);
    assert.match(text, /He builds agents\./);
  });
}

test("a streamed reply that breaks the contract is dropped for the next model, which keeps it", async () => {
  answers = [(signal) => sse(signal, ["Sure! He is great.\n", "More."]), (signal) => sse(signal, ["BRIEF: x | SHOW: stay\n", "Hi"])];
  const { res } = await chat({ stream: true }, { "x-contract-first-line": REPLY_START });
  assert.equal(res.status, 200);
  assert.equal(asked.length, 2);
  assert.equal(res.headers.get("x-dumbledore-tried")!.split(",").length, 2);
});

test("a line of text before a real streamed tool call is accepted, as it is unstreamed", async () => {
  answers = [(signal) => sse(signal, ["Let me look that up.\n", toolCall])];
  const { res, text } = await chat({ stream: true, tools: [SEARCH] }, { "x-contract-first-line": REPLY_START });
  assert.equal(res.status, 200);
  assert.equal(asked.length, 1);
  assert.match(text, /search_site/);
});

test("a tool call typed out as text over several lines is a broken reply", async () => {
  answers = [(signal) => sse(signal, ["{\n", '  "name": "search_site",\n', '  "arguments": {"query": "x"}\n}']), () => reply("ok")];
  const { res } = await chat({ stream: true, tools: [SEARCH] }, { "x-only-model": "groq-20b" });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("x-dumbledore-model"), null);
});

test("measuring one model, a rejected reply comes back in the error, so the measurement can keep it", async () => {
  answers = [() => reply("Sure! He is great.")];
  const { json } = await chat({}, { "x-only-model": "groq-20b", "x-contract-first-line": REPLY_START });
  assert.equal(json().error.dropped[0].why, "first line broke the contract");
  assert.equal(json().error.dropped[0].reply, "Sure! He is great.");
});

// ── time ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("the role's timeout covers the first line only: a long answer after it is never cut", async () => {
  const role = R.roles["writer-L1"], timeout = role.timeout;
  role.timeout = 0.3;
  try {
    answers = [(signal) => sse(signal, ["BRIEF: x | SHOW: stay\n", "one ", "two ", "three ", "four.", usageChunk(321)], { gap: 150 })];
    const { res, text } = await chat({ stream: true }, { "x-only-model": "groq-20b", "x-contract-first-line": REPLY_START, "x-deadline-ms": "10000" });
    assert.equal(res.status, 200);
    assert.match(text, /four\./);
    assert.doesNotMatch(text, /"cut"/);
    assert.equal(upstash.get(`use:${label("groq-20b")}:tok:${minute()}`), 321); // settled from the stream's own count
  } finally {
    role.timeout = timeout;
  }
});

test("the walk stops in time to answer before the caller's deadline", async () => {
  const role = R.roles["writer-L1"], timeout = role.timeout;
  role.timeout = 0.5;
  try {
    answers = Array.from({ length: 10 }, () => slow(5000, () => reply("late")));
    const started = Date.now();
    const { res, json } = await chat({}, { "x-deadline-ms": "3000" });
    assert.equal(res.status, 503);
    assert.equal(json().error.code, "deadline");
    assert.ok(Date.now() - started < 3000, "answered after the deadline");
    assert.ok(asked.length >= 1 && asked.length < 10);
  } finally {
    role.timeout = timeout;
  }
});

test("a role with a short timeout walks its pool inside its own deadline: the care check is never busy before it asks", async () => {
  const care = R.roles["care"];
  assert.ok(care && care.timeout * 1000 < 2000, "the care role's timeout is the short case this test is about");
  answers = [() => new Response("no neurons left today", { status: 429 }), () => reply("yes")];
  const started = Date.now();
  const { res, json } = await chat({ model: "dumbledore/care", max_tokens: 8 }, { "x-deadline-ms": String(care.timeout * 2000) });
  assert.equal(res.status, 200, JSON.stringify(json()));
  assert.equal(json().choices[0].message.content, "yes");
  assert.equal(asked.length, 2);
  assert.ok(Date.now() - started < care.timeout * 2000, "answered after the deadline");
});

test("the care check at the deadline the agent sends (judge.CARE_CAP): a slow first model leaves time for a second", async () => {
  const cap = Number(/^CARE_CAP = ([\d.]+)/m.exec(readFileSync("agent/judge.py", "utf8"))![1]) * 1000;
  answers = [slow(5000, () => reply("no")), slow(300, () => reply("yes"))];
  const started = Date.now();
  const { res, json } = await chat({ model: "dumbledore/care", max_tokens: 8 }, { "x-deadline-ms": String(cap) });
  assert.equal(res.status, 200, JSON.stringify(json()));
  assert.equal(json().choices[0].message.content, "yes");
  assert.equal(asked.length, 2);
  assert.ok(Date.now() - started < cap, "answered after the agent stopped waiting");
});

test("a stream that breaks off after it was passed on ends with an error event the agent sees", async () => {
  answers = [(signal) => sse(signal, ["BRIEF: x | SHOW: stay\n", "He built ", "the rest"], { gap: 30, breakAfter: 2 })];
  const { res, text } = await chat({ stream: true }, { "x-only-model": "groq-20b", "x-contract-first-line": REPLY_START });
  assert.equal(res.status, 200);
  const last = text.trim().split("\n").at(-1)!;
  assert.equal(JSON.parse(last.slice(5)).error.code, "cut");
  assert.equal(upstash.hgetall(`gateway:fails:${today()}`)["groq-20b:cut"], 1);
});

// ── outages and pauses ──────────────────────────────────────────────────────────────────────────────────────────────
test("5xx from two networks pause the model; from three, the provider (the direct path's breaker)", async () => {
  for (const who of ["net-a", "net-b"]) {
    answers = [() => new Response("down", { status: 502 })];
    await chat({}, { "x-only-model": "groq-20b", "x-caller": who });
  }
  assert.ok(upstash.ttl(`paused:${label("groq-20b")}`) > 0);
  assert.equal(upstash.exists("paused:provider:groq"), false);
  answers = [() => new Response("down", { status: 502 })];
  await chat({}, { "x-only-model": "groq-120b", "x-caller": "net-c" });
  assert.ok(upstash.ttl("paused:provider:groq") > 0);
});

test("one network's failures never pause a model for everyone", async () => {
  for (let i = 0; i < 3; i++) {
    answers = [() => new Response("down", { status: 502 })];
    await chat({}, { "x-only-model": "groq-20b", "x-caller": "net-solo" });
  }
  assert.equal(upstash.exists(`paused:${label("groq-20b")}`), false);
  assert.equal(upstash.hgetall(`gateway:fails:${today()}`)["groq-20b:502"], 3);
});

test("a 429 of the provider's whole account pauses the provider; a model's own 429 pauses the model", async () => {
  answers = [() => new Response("Rate limit exceeded: free-models-per-day", { status: 429 })];
  await chat({}, { "x-only-model": "or-lightning" });
  assert.ok(upstash.ttl("paused:provider:openrouter") > 3000);
  answers = [() => new Response("Rate limit reached for tokens per minute (TPM). Please try again in 1.5s.", { status: 429 })];
  await chat({}, { "x-only-model": "groq-20b" });
  assert.ok(upstash.ttl(`paused:${label("groq-20b")}`) > 0);
  assert.equal(upstash.exists("paused:provider:groq"), false);
});

test("a paused model is not asked", async () => {
  upstash.setex(`paused:${label("groq-20b")}`, 60);
  const { res } = await chat({}, { "x-only-model": "groq-20b" });
  assert.equal(res.status, 503);
  assert.equal(asked.length, 0);
});

test("excluded models are not asked", async () => {
  const pool = R.roles["writer-L1"].pool.filter((n) => ["groq", "gemini", "nvidia", "openrouter"].includes(R.models[n].provider));
  answers = [() => reply("BRIEF: x | SHOW: stay\nHi")];
  await chat({}, { "x-exclude-model": `${label(pool[0])}, ${label(pool[1])}` });
  assert.equal(asked[0].body.model, R.models[pool[2]].model);
});

// ── Upstash failing ─────────────────────────────────────────────────────────────────────────────────────────────────
test("with Upstash failing, calls are still counted and pauses still hold, in this isolate's memory; /health says so", async () => {
  upstashDown = true;
  answers = [() => reply("Hello")];
  assert.equal((await chat({}, { "x-only-model": "groq-20b" })).res.status, 200);
  assert.equal(isolate.memory.get(`use:${label("groq-20b")}:req:${minute()}`), 1);
  answers = [() => new Response("Rate limit reached. Please try again in 20s.", { status: 429 })];
  await chat({}, { "x-only-model": "groq-120b" });
  await chat({}, { "x-only-model": "groq-120b" }); // paused in memory: not asked again
  assert.equal(asked.length, 2);
  const health = await call("/health");
  assert.equal(health.json().status, "degraded");
  assert.match(health.json().store, /failing/);
  assert.equal(health.json().failures["groq-120b:429"], 1);
});
