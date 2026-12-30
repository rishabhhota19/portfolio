/**
 * The free budget the gateway books every call in: the same Upstash Redis keys, scripts, limits, margins and pause
 * keys as the agent's direct path (agent/usage.py), so one count covers both paths, and economy mode, the agent's
 * health report, the judge and the embeddings (which share Cloudflare's neurons) see every call. The scripts and the
 * numbers come from routes.json, exported from usage.py by agent/export_routes.py, never retyped here; the key names
 * are written out below exactly as usage._counters writes them.
 *
 * Upstash not configured (local dev) or failing (down, slow, an error answer, its free monthly commands used up):
 * this isolate keeps the counts and pauses in its own memory by the same rules, as usage.py does on the agent's side.
 * Limits and pauses still hold, per isolate instead of for everyone; nothing runs unmetered. A failure is logged,
 * shown on /health, and Upstash is asked again RETRY_STORE_MS later (a failing store is not paid for on every call).
 */

import routes from "./routes.json";

export type Env = Record<string, string | undefined> & {
  GATEWAY_KEY?: string; GATEWAY_CI_KEY?: string; UPSTASH_REDIS_REST_URL?: string; UPSTASH_REDIS_REST_TOKEN?: string;
};
export type Model = {
  provider: string; model: string; rpm: number; rpd: number; tpm: number; tpd: number;
  context: number; neurons: number[]; reasoning: boolean; extra: Record<string, unknown>;
};
export type Limits = { rpm?: number; rpd?: number; neurons_day?: number };
type Budget = {
  reserve: string; adjust: string; pause: string; fair_share: number; pace: number; neuron_margin: number;
  ttl: { minute: number; hour: number; day: number };
  outage: { networks: number; pause: number }; breaker: { networks: number; pause: number };
};

const B = (routes as unknown as { budget: Budget }).budget;
const STORE_TIMEOUT_MS = 2000; // an Upstash call slower than this counts as failing
const RETRY_STORE_MS = 30_000;
const FAILURES_TTL = 8 * 86400; // the failure counts are kept a week

// ── this isolate's memory: the few Redis commands the scripts use, with Redis's expiry rules ─────────────────────────
type Entry = { value: number | Set<string> | Map<string, number>; expires: number };

export class Memory {
  private data = new Map<string, Entry>();

  private live(key: string): Entry | undefined {
    const e = this.data.get(key);
    if (e && e.expires && e.expires <= Date.now()) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }

  private make(key: string, value: Entry["value"]): Entry {
    if (this.data.size > 5000) for (const k of [...this.data.keys()]) this.live(k); // drop what has expired
    const e = { value, expires: 0 };
    this.data.set(key, e);
    return e;
  }

  exists(key: string): boolean { return this.live(key) !== undefined; }
  get(key: string): number { return Number(this.live(key)?.value ?? 0); }
  ttl(key: string): number {
    const e = this.live(key);
    return !e ? -2 : e.expires ? Math.ceil((e.expires - Date.now()) / 1000) : -1;
  }
  incrby(key: string, n: number): void {
    const e = this.live(key);
    if (e) e.value = Number(e.value) + n;
    else this.make(key, n);
  }
  expire(key: string, seconds: number): void {
    const e = this.live(key);
    if (e) e.expires = Date.now() + seconds * 1000;
  }
  setex(key: string, seconds: number): void { this.make(key, 1).expires = Date.now() + seconds * 1000; }
  sadd(key: string, member: string): void {
    const e = this.live(key) ?? this.make(key, new Set<string>());
    (e.value as Set<string>).add(member);
  }
  scard(key: string): number { return (this.live(key)?.value as Set<string> | undefined)?.size ?? 0; }
  hincrby(key: string, field: string, n: number): void {
    const e = this.live(key) ?? this.make(key, new Map<string, number>());
    const fields = e.value as Map<string, number>;
    fields.set(field, (fields.get(field) ?? 0) + n);
  }
  hgetall(key: string): Record<string, number> {
    return Object.fromEntries((this.live(key)?.value as Map<string, number> | undefined) ?? []);
  }
}

// ── the scripts: Lua for Upstash, and the same steps in this isolate's memory ────────────────────────────────────────
export type Script = { lua: string; run: (r: Memory, keys: string[], args: string[]) => number | number[] };

/** usage.RESERVE: books the first of the models given that has room. KEYS = for each model, its pause flag, its
 * provider's, then its counters; ARGV = for each model, how many counters, then amount, limit and ttl for each. Returns
 * a code for each model looked at: 1 = booked (the last), 0 = paused, n >= 3 = the counter (the n-th of that model's
 * keys) that had no room. In memory each counter keeps its own ttl; Upstash gives them all the longest (one command). */
export const RESERVE: Script = {
  lua: B.reserve,
  run: (r, keys, args) => {
    const codes: number[] = [];
    for (let k = 0, a = 0; k < keys.length;) {
      const n = Number(args[a]);
      const own = Array.from({ length: n }, (_, i) => ({ key: keys[k + 2 + i], amount: Number(args[a + 1 + i * 3]),
        limit: Number(args[a + 2 + i * 3]), ttl: Number(args[a + 3 + i * 3]) }));
      const full = own.findIndex((c) => c.limit > 0 && r.get(c.key) + c.amount > c.limit);
      const code = r.exists(keys[k]) || r.exists(keys[k + 1]) ? 0 : full < 0 ? 1 : full + 3;
      codes.push(code);
      if (code === 1) {
        for (const c of own) {
          const created = !r.exists(c.key);
          r.incrby(c.key, c.amount);
          if (created) r.expire(c.key, c.ttl);
        }
        break;
      }
      k += 2 + n;
      a += 1 + n * 3;
    }
    return codes;
  },
};

/** usage.ADJUST: adds ARGV[i] to KEYS[i], leaving counters that already expired alone. */
export const ADJUST: Script = {
  lua: B.adjust,
  run: (r, keys, args) => {
    keys.forEach((k, i) => r.exists(k) && r.incrby(k, Number(args[i])));
    return 1;
  },
};

/** usage.PAUSE: pauses KEYS[1] for ARGV[1] seconds, never shortening a longer pause. */
export const PAUSE: Script = {
  lua: B.pause,
  run: (r, keys, args) => {
    if (r.ttl(keys[0]) < Number(args[0])) r.setex(keys[0], Number(args[0]));
    return 1;
  },
};

/** One failed attempt. KEYS = the day's failure counts, the model's and its provider's failing networks this minute
 * (usage.failed_networks' keys), their pause flags. ARGV = what failed ("<model>:<status>"), the counts' TTL, the
 * network that saw it ('' for a failure one request can cause: a contract break, a 400), the outage and breaker rules
 * (usage.py: so many networks in a minute pause the model, then the provider), and a pause the provider asked for, for
 * the model and for the provider (0: none). Counts only: never a word of the request. */
export const FAILED: Script = {
  lua: `
local function pause(key, s) s = tonumber(s) if s > 0 and redis.call('TTL', key) < s then redis.call('SET', key, '1', 'EX', s) end end
redis.call('HINCRBY', KEYS[1], ARGV[1], 1) redis.call('EXPIRE', KEYS[1], ARGV[2])
if ARGV[3] ~= '' then
  redis.call('SADD', KEYS[2], ARGV[3]) redis.call('EXPIRE', KEYS[2], 120)
  redis.call('SADD', KEYS[3], ARGV[3]) redis.call('EXPIRE', KEYS[3], 120)
  if redis.call('SCARD', KEYS[2]) >= tonumber(ARGV[4]) then pause(KEYS[4], ARGV[5]) end
  if redis.call('SCARD', KEYS[3]) >= tonumber(ARGV[6]) then pause(KEYS[5], ARGV[7]) end
end
pause(KEYS[4], ARGV[8]) pause(KEYS[5], ARGV[9])
return 1`,
  run: (r, keys, args) => {
    const pause = (key: string, s: number) => s > 0 && r.ttl(key) < s && r.setex(key, s);
    r.hincrby(keys[0], args[0], 1);
    r.expire(keys[0], Number(args[1]));
    if (args[2] !== "") {
      for (const k of [keys[1], keys[2]]) {
        r.sadd(k, args[2]);
        r.expire(k, 120);
      }
      if (r.scard(keys[1]) >= Number(args[3])) pause(keys[3], Number(args[4]));
      if (r.scard(keys[2]) >= Number(args[5])) pause(keys[4], Number(args[6]));
    }
    pause(keys[3], Number(args[7]));
    pause(keys[4], Number(args[8]));
    return 1;
  },
};

// ── where the counts live ────────────────────────────────────────────────────────────────────────────────────────────
/** This isolate's state. Exported for the offline tests (worker.test.ts), which start each case from a fresh one. */
export const isolate = { memory: new Memory(), failingSince: 0, retryAt: 0, lastError: "" };

const configured = (env: Env) => Boolean(env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN);

async function upstash(env: Env, command: (string | number)[]): Promise<unknown> {
  const res = await fetch(env.UPSTASH_REDIS_REST_URL!, {
    method: "POST",
    headers: { authorization: `Bearer ${env.UPSTASH_REDIS_REST_TOKEN}` },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => null)) as { result?: unknown; error?: string } | null;
  if (!res.ok || !data || data.error !== undefined) throw new Error(`HTTP ${res.status}${data?.error ? `: ${data.error}` : ""}`);
  return data.result;
}

/** Runs a script on Upstash, or in this isolate's memory when Upstash is not configured or failing. */
async function run(env: Env, script: Script, keys: string[], args: (string | number)[]): Promise<number | number[]> {
  const strings = args.map(String);
  if (configured(env) && Date.now() >= isolate.retryAt) {
    try {
      const reply = await upstash(env, ["EVAL", script.lua, keys.length, ...keys, ...strings]);
      const result = Array.isArray(reply) ? reply.map(Number) : Number(reply);
      if (isolate.failingSince) console.log("[gateway] Upstash answers again: counting there");
      isolate.failingSince = 0;
      return result;
    } catch (err) {
      isolate.failingSince ||= Date.now();
      isolate.retryAt = Date.now() + RETRY_STORE_MS;
      isolate.lastError = String((err as Error)?.message ?? err).slice(0, 160);
      console.log(`[gateway] Upstash failing (${isolate.lastError}): counting in this isolate's memory, asking again in ${RETRY_STORE_MS / 1000}s`);
    }
  }
  return script.run(isolate.memory, keys, strings);
}

/** Where the counts live right now, for /health. */
export function storeStatus(env: Env): { store: string; failing?: string } {
  if (!configured(env)) return { store: "memory (Upstash not configured)" };
  if (isolate.failingSince) {
    return { store: "memory (Upstash failing)", failing: `since ${new Date(isolate.failingSince).toISOString()}: ${isolate.lastError}` };
  }
  return { store: "upstash" };
}

// ── booking ─────────────────────────────────────────────────────────────────────────────────────────────────────────
type Counter = { key: string; amount: number; limit: number; ttl: number; window: string };
export type Booking = { keys: string[]; amounts: number[]; tokensAt: number[]; neuronsAt: number[] };
/** A model a call could go to, and what the call would use of its budget. */
export type Candidate = { m: Model; limits: Limits; tokens: number; neurons: number };

const day = (now: number) => new Date(now).toISOString().slice(0, 10);
const label = (m: Model) => `${m.provider}/${m.model}`;

/** Every counter a call books: usage._counters, key for key (a window that can never refuse and nobody reads is left out
 * there too). paced: the hourly pace is enforced (false: still counted).
 * who: the caller's network, whose fair share of each daily limit is booked too. share: the part of each daily limit
 * this caller may fill (x-budget-share, CI's cap), counted in the same counters as everyone's. */
export function counters(m: Model, limits: Limits, tokens: number, neurons: number, paced: boolean, who: string,
  share: number, now = Date.now()): Counter[] {
  const n = label(m), p = m.provider;
  const minute = Math.floor(now / 60_000), hour = Math.floor(now / 3_600_000), today = day(now);
  const hourly = (daily: number | undefined) => (daily && paced ? Math.ceil((daily / 24) * B.pace) : 0);
  const fair = (daily: number) => Math.max(1, Math.floor(daily * B.fair_share));
  const cap = (daily: number | undefined) => (daily ? Math.max(1, Math.floor(daily * share)) : 0);
  const { minute: M, hour: H, day: D } = B.ttl;
  const c: Counter[] = [];
  const add = (key: string, amount: number, limit: number, ttl: number, window: string) => c.push({ key, amount, limit, ttl, window });
  if (m.rpm) add(`use:${n}:req:${minute}`, 1, m.rpm, M, "minute");
  add(`use:${n}:tok:${minute}`, tokens, m.tpm, M, "minute");
  if (m.rpd) add(`use:${n}:req:h${hour}`, 1, hourly(m.rpd), H, "hour");
  if (m.tpd) add(`use:${n}:tok:h${hour}`, tokens, hourly(m.tpd), H, "hour");
  add(`use:${n}:req:${today}`, 1, cap(m.rpd), D, "day");
  add(`use:${n}:tok:${today}`, tokens, cap(m.tpd), D, "day");
  if (who && m.rpd) add(`use:${n}:req:${today}:${who}`, 1, fair(m.rpd), D, "share");
  if (who && m.tpd) add(`use:${n}:tok:${today}:${who}`, tokens, fair(m.tpd), D, "share");
  if (limits.rpm) add(`use:${p}:req:${minute}`, 1, limits.rpm, M, "minute");
  if (limits.rpd) {
    add(`use:${p}:req:${today}`, 1, cap(limits.rpd), D, "day");
    add(`use:${p}:req:h${hour}`, 1, hourly(limits.rpd), H, "hour");
    if (who) add(`use:${p}:req:${today}:${who}`, 1, fair(limits.rpd), D, "share");
  }
  if (limits.neurons_day) {
    const daily = Math.floor(limits.neurons_day * B.neuron_margin);
    add(`use:${p}:neu:${today}`, neurons, cap(daily), D, "day");
    add(`use:${p}:neu:h${hour}`, neurons, hourly(daily), H, "hour");
    if (who) add(`use:${p}:neu:${today}:${who}`, neurons, fair(daily), D, "share");
  }
  return c;
}

/** Books one call with the first of these models that has room, all or nothing, in one script: three billed commands
 * however many models are full (asked one by one, each full model cost two more).
 * why: for each model passed over, in order, what stopped it: paused, minute, hour, day or share. The model booked is
 * the one after them; without a booking, every model was passed over. */
export async function reserve(env: Env, models: Candidate[], paced: boolean, who: string, share: number): Promise<{ booking: Booking | null; why: string[] }> {
  const all = models.map((x) => counters(x.m, x.limits, x.tokens, x.neurons, paced, who, share));
  const codes = [await run(env, RESERVE,
    models.flatMap(({ m }, i) => [`paused:${label(m)}`, `paused:provider:${m.provider}`, ...all[i].map((c) => c.key)]),
    all.flatMap((own) => [own.length, ...own.flatMap((c) => [c.amount, c.limit, c.ttl])]))].flat();
  const booked = codes.indexOf(1);
  const why = (booked < 0 ? codes : codes.slice(0, booked)).map((code, i) => (code === 0 ? "paused" : (all[i][code - 3]?.window ?? "busy")));
  if (booked < 0) return { booking: null, why };
  const own = all[booked], keys = own.map((c) => c.key);
  const at = (part: string) => keys.flatMap((k, i) => (k.includes(part) ? [i] : []));
  return { booking: { keys, amounts: own.map((c) => c.amount), tokensAt: at(":tok:"), neuronsAt: at(":neu:") }, why };
}

/** Corrects a booking to what the call really used (the provider answered: the request stays counted). */
export async function settle(env: Env, b: Booking, tokens: number, neurons: number): Promise<void> {
  const deltas = b.amounts.map((a, i) => (b.tokensAt.includes(i) ? tokens - a : b.neuronsAt.includes(i) ? neurons - a : 0));
  const keys = b.keys.filter((_, i) => deltas[i]);
  if (keys.length) await run(env, ADJUST, keys, deltas.filter((d) => d));
}

/** Gives a whole booking back: the provider produced no answer (an error, a timeout, no connection). */
export async function refund(env: Env, b: Booking): Promise<void> {
  await run(env, ADJUST, b.keys, b.amounts.map((a) => -a));
}

/** Records a failed attempt (FAILED): its count, the outage rules, and any pause the provider asked for. */
export async function failure(env: Env, m: Model, what: string, o: { network?: string; model?: number; provider?: number } = {}): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000);
  await run(env, FAILED,
    [`gateway:fails:${day(Date.now())}`, `fail:${label(m)}:${minute}`, `fail:provider:${m.provider}:${minute}`,
      `paused:${label(m)}`, `paused:provider:${m.provider}`],
    [what, FAILURES_TTL, o.network ?? "", B.outage.networks, B.outage.pause, B.breaker.networks, B.breaker.pause,
      Math.min(3600, Math.round(o.model ?? 0)), Math.min(3600, Math.round(o.provider ?? 0))]);
}

/** Today's failed attempts, per "<model>:<status>" (for /health with the key). */
export async function failures(env: Env): Promise<Record<string, number>> {
  const key = `gateway:fails:${day(Date.now())}`;
  if (configured(env) && Date.now() >= isolate.retryAt) {
    try {
      const flat = (await upstash(env, ["HGETALL", key])) as string[] | null;
      const out: Record<string, number> = {};
      for (let i = 0; flat && i < flat.length; i += 2) out[flat[i]] = Number(flat[i + 1]);
      return out;
    } catch { /* read below from this isolate's memory, as the counts were */ }
  }
  return isolate.memory.hgetall(key);
}
