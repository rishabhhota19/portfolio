import "server-only";
import * as Sentry from "@sentry/nextjs";
import { Redis } from "@upstash/redis";

// Small key-value surface for rate limits, the daily LLM budget and provider cooldowns.
// Uses Upstash Redis when configured (Vercel Marketplace sets KV_REST_API_*; the Upstash console gives
// UPSTASH_REDIS_REST_*). Falls back to process memory for local development.
interface Store {
  incr(key: string, ttlSeconds: number, by?: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  push(key: string, value: string, ttlSeconds: number): Promise<void>; // append to a list; that item lives ttlSeconds
  peek(key: string, count: number): Promise<string[]>; // read up to `count` live items from the front of a list
  remove(key: string, items: string[]): Promise<void>; // take those items out (after they were handled)
}

// Counter and list writes as one script each: one round trip, and the expiry can never be lost between two calls. Upstash
// bills the script and each redis.call inside it, so a counter is dated only when it is new (its value is then the amount
// just added; a refund can bring it back to that, and dating it again does no harm).
const INCR = "local n = redis.call('INCRBY', KEYS[1], ARGV[2]) if n == tonumber(ARGV[2]) then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n";
// A list item lives a set time from its own push, not from the list's newest one: each is stored as "<deadline ms>|value".
// Items are pushed in time order, so the expired ones are at the front: the scripts drop them, then set the list to
// expire with its oldest item, so even a list nobody touches again keeps nothing past an item's deadline (it may end a
// newer item early; that is the side to err on). An item without a deadline, from before they were kept, stops the
// pruning, and the list's own expiry from then still covers it.
const PRUNE = `local function prune(key, now)
  while true do
    local head = redis.call('LINDEX', key, 0)
    if not head then return end
    local due = string.match(head, '^(%d+)|')
    if not due then return end
    if tonumber(due) > now then redis.call('PEXPIREAT', key, due) return end
    redis.call('LPOP', key)
  end
end
`;
const PUSH = `${PRUNE}redis.call('RPUSH', KEYS[1], ARGV[1]) prune(KEYS[1], tonumber(ARGV[2])) return 1`;
const PEEK = `${PRUNE}prune(KEYS[1], tonumber(ARGV[1])) return redis.call('LRANGE', KEYS[1], 0, tonumber(ARGV[2]) - 1)`;
// Items are named by their value: the stored entry is found by what follows its deadline.
const REMOVE = `local want = {}
for i = 1, #ARGV do want[ARGV[i]] = (want[ARGV[i]] or 0) + 1 end
for _, entry in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
  local value = string.match(entry, '^%d+|(.*)$') or entry
  if (want[value] or 0) > 0 then
    redis.call('LREM', KEYS[1], 1, entry)
    want[value] = want[value] - 1
  end
end
return 1`;
const unstamp = (entry: string) => /^\d+\|([\s\S]*)$/.exec(entry)?.[1] ?? entry;

class RedisStore implements Store {
  constructor(private redis: Redis) {}

  async incr(key: string, ttlSeconds: number, by = 1) {
    return Number(await this.redis.eval(INCR, [key], [String(Math.max(1, Math.ceil(ttlSeconds))), String(by)]));
  }

  async get(key: string) {
    // The Upstash client turns stored JSON back into objects; callers expect the string they saved
    // (String() would give "[object Object]" — that broke a visit's second chat summary and its lead).
    const v = await this.redis.get<unknown>(key);
    return v == null ? null : typeof v === "string" ? v : JSON.stringify(v);
  }

  async set(key: string, value: string, ttlSeconds: number) {
    await this.redis.set(key, value, { ex: Math.max(1, Math.ceil(ttlSeconds)) });
  }

  async push(key: string, value: string, ttlSeconds: number) {
    const now = Date.now();
    await this.redis.eval(PUSH, [key], [`${now + Math.max(1, Math.ceil(ttlSeconds)) * 1000}|${value}`, String(now)]);
  }

  async peek(key: string, count: number) {
    const items = await this.redis.eval<string[], unknown[] | null>(PEEK, [key], [String(Date.now()), String(count)]);
    return (items ?? []).map((x) => unstamp(typeof x === "string" ? x : JSON.stringify(x)));
  }

  async remove(key: string, items: string[]) {
    if (items.length) await this.redis.eval(REMOVE, [key], items);
  }
}

class MemoryStore implements Store {
  private data = new Map<string, { value: string; expires: number }>();

  private live(key: string) {
    const hit = this.data.get(key);
    if (hit && hit.expires < Date.now()) {
      this.data.delete(key);
      return undefined;
    }
    return hit;
  }

  async incr(key: string, ttlSeconds: number, by = 1) {
    const hit = this.live(key);
    const n = (hit ? Number(hit.value) : 0) + by;
    this.data.set(key, { value: String(n), expires: hit?.expires ?? Date.now() + ttlSeconds * 1000 });
    return n;
  }

  async get(key: string) {
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlSeconds: number) {
    this.data.set(key, { value, expires: Date.now() + ttlSeconds * 1000 });
  }

  private lists = new Map<string, { value: string; due: number }[]>();

  private liveList(key: string) {
    const now = Date.now();
    const left = (this.lists.get(key) ?? []).filter((item) => item.due > now);
    this.lists.set(key, left);
    return left;
  }

  async push(key: string, value: string, ttlSeconds: number) {
    this.lists.set(key, [...this.liveList(key), { value, due: Date.now() + ttlSeconds * 1000 }]);
  }

  async peek(key: string, count: number) {
    return this.liveList(key).slice(0, count).map((item) => item.value);
  }

  async remove(key: string, items: string[]) {
    const left = [...this.liveList(key)];
    for (const item of items) {
      const i = left.findIndex((x) => x.value === item);
      if (i >= 0) left.splice(i, 1);
    }
    this.lists.set(key, left);
  }
}

/**
 * Upstash first; if it errors (an outage, or the free tier's monthly cap), process memory, so chat and leads keep working
 * with per-instance limits instead of failing. The model providers' own free quotas still cap spending at zero.
 */
class FallbackStore implements Store {
  private memory = new MemoryStore();
  private warned = false;
  private restUntil = 0;
  constructor(private primary: Store) {}

  private async use<T>(op: (s: Store) => Promise<T>): Promise<T> {
    if (Date.now() < this.restUntil) return op(this.memory);
    try {
      return await op(this.primary);
    } catch (err) {
      // Unreachable, not refused (an answer from Upstash is an UpstashError): the next calls would wait just as long,
      // so memory serves them for half a minute, then Redis is tried again.
      if ((err as Error)?.name !== "UpstashError") this.restUntil = Date.now() + 30_000;
      if (!this.warned) {
        console.error("[store] Upstash failed, using memory:", err);
        Sentry.captureMessage("Upstash Redis failed: limits and budgets are per server instance until it answers", "warning");
      }
      this.warned = true;
      return op(this.memory);
    }
  }

  incr(key: string, ttlSeconds: number, by = 1) { return this.use((s) => s.incr(key, ttlSeconds, by)); }
  get(key: string) { return this.use((s) => s.get(key)); }
  set(key: string, value: string, ttlSeconds: number) { return this.use((s) => s.set(key, value, ttlSeconds)); }
  push(key: string, value: string, ttlSeconds: number) { return this.use((s) => s.push(key, value, ttlSeconds)); }
  peek(key: string, count: number) { return this.use((s) => s.peek(key, count)); }
  remove(key: string, items: string[]) { return this.use((s) => s.remove(key, items)); }
}

function createRedis() {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  // One quick retry and a hard limit for the whole command (its retries included): this client waited over 4 s for an
  // address that didn't answer, and a chat message makes six of these calls before the agent is asked.
  if (url && token) return new Redis({ url, token, retry: { retries: 1, backoff: () => 150 }, signal: () => AbortSignal.timeout(2500) });
  if (process.env.VERCEL_ENV === "production") {
    console.warn("[store] Upstash Redis is not configured — rate limits are per-instance only.");
  }
  return null;
}

const globalForStore = globalThis as unknown as { __portfolioRedis?: Redis | null; __portfolioStore?: Store };
/** The shared Upstash client, or null locally (then everything falls back to process memory). */
export const redis: Redis | null = (globalForStore.__portfolioRedis ??= createRedis());
export const store: Store = (globalForStore.__portfolioStore ??= redis ? new FallbackStore(new RedisStore(redis)) : new MemoryStore());

const nearby = new Map<string, { n: number; until: number }>();

/** The same limit kept in this server instance's memory, checked before Redis: a flood from one network is turned
 * away without spending Upstash commands (the free plan counts every one, even a rejection). */
export function allowNearby(key: string, max: number, windowSeconds: number) {
  const now = Date.now();
  const hit = nearby.get(key);
  if (!hit || hit.until <= now) {
    if (nearby.size > 10_000) nearby.clear();
    nearby.set(key, { n: 1, until: now + windowSeconds * 1000 });
    return true;
  }
  return ++hit.n <= max;
}

const over = new Set<string>(); // windows Redis has already said are over their limit

const windowKey = (key: string, windowSeconds: number) => `rl:${key}:${Math.floor(Date.now() / 1000 / windowSeconds)}`;

/** Fixed-window counter. Returns true while `key` is under `max` hits per `windowSeconds`.
 * Once Redis says a window is over its limit, this instance remembers it: a counter only goes up, so every later
 * request in that window is refused from memory. Without that, each refusal still spent an Upstash command, and a
 * flood that was being turned away could use up the free plan's commands and take the limits down for everyone. */
export async function allow(key: string, max: number, windowSeconds: number) {
  const window = windowKey(key, windowSeconds);
  if (over.has(window)) return false;
  const n = await store.incr(window, windowSeconds);
  if (n <= max) return true;
  if (over.size > 10_000) over.clear(); // old windows are never asked about again; this only bounds the memory
  over.add(window);
  return false;
}

/** A limit that counts only what went through (a call request that was booked). The place is taken first, so two
 * requests at once can't both have the last one, and release() gives it back, to the window it was taken from, when
 * the request fails after all. A refused request gives its count straight back, so a place released later is free
 * again; that is also why a full window isn't remembered in memory as allow() does: its count can go down. Put it
 * behind an allow() per network, which turns a flood away first. Null when the window is full. */
export async function take(key: string, max: number, windowSeconds: number) {
  const window = windowKey(key, windowSeconds);
  const release = () => store.incr(window, windowSeconds, -1).then(() => undefined);
  if ((await store.incr(window, windowSeconds)) <= max) return { release };
  await release();
  return null;
}

/** A whole number from the environment; blank, missing or invalid means `fallback` (Number("") would be 0). */
export function envNumber(name: string, fallback: number) {
  const raw = process.env[name]?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// Chat answers and chat summaries are counted separately; "budget-net:<network>" is one network's share of answers.
type Budget = "budget" | "budget-summary" | `budget-net:${string}`;
const budgetKey = (name: Budget) => `${name}:${new Date().toISOString().slice(0, 10)}`; // per UTC day

/** Counts one LLM call against today's budget of that name (the whole site's, unless named). */
export async function spendDailyBudget(max: number, name: Budget = "budget") {
  return (await store.incr(budgetKey(name), 60 * 60 * 26)) <= max;
}

/** Gives the call back when the reply needed no model (a greeting, a cached answer, a refusal, a page jump). */
export async function refundDailyBudget(name: Budget = "budget") {
  await store.incr(budgetKey(name), 60 * 60 * 26, -1);
}

export async function setCooldown(provider: string, seconds: number) {
  await store.set(`cooldown:${provider}`, "1", seconds);
}

export async function isCoolingDown(provider: string) {
  return (await store.get(`cooldown:${provider}`)) !== null;
}

/** True the first time a given key is seen within `ttlSeconds` (used to dedupe logging). */
export async function firstTime(key: string, ttlSeconds: number) {
  return (await store.incr(`once:${key}`, ttlSeconds)) === 1;
}

/** Holds `key` for one caller, for at most `ttlSeconds`. Null when someone else holds it. Only the holder gets a
 * release(), so a caller that was refused can't free it. */
export async function claim(key: string, ttlSeconds: number) {
  if (!(await firstTime(key, ttlSeconds))) return null;
  return { release: () => store.set(`once:${key}`, "0", ttlSeconds) };
}
