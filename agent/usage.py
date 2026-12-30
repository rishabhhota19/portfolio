"""Free-tier budgets, shared by every server instance (Upstash Redis; process memory when running locally).

The key idea: *reserve, then call*. Before calling a model, one atomic Redis script checks every limit that applies
(requests and tokens per minute, per hour and per day, plus the provider's shared pool) and — only if all of them
have room — counts the call. Ten visitors asking in the same second therefore each get a model that really has
room, instead of all hitting the same one and getting rate-limited. After the call, the reservation is corrected
to the real token count the provider reported (or refunded if the call failed).

No single visitor can switch a model off for everyone:
  - each network (a hash of its IP, sent by the gateway) may use at most FAIR_SHARE of any daily limit;
  - a model or provider is paused only when Groq/Gemini/… say the account is limited (429) or its key is wrong, or when
    failures come from several different networks within a minute (a real outage), never because of one request.

The model gateway (cloudflare/gateway) books its calls in this same budget: the same keys, scripts (RESERVE, ADJUST,
PAUSE), limits, margins and pause keys, exported to it in routes.json (agent/export_routes.py). One count covers both
paths, so economy mode, the health report, the judge and the embeddings see every call. Change them together.
"""

import contextvars
import math
import time
from dataclasses import dataclass

from .config import env
from .llm import PACE, PROVIDER_LIMITS, FreeModel

# How long a counter lives. Its name holds its window, so it only has to outlive that. A day's counter gets two hours more
# than the day (servers' clocks differ) and no longer: each booking dates it again (RESERVE).
DAY_TTL, HOUR_TTL, MINUTE_TTL, SESSION_TTL = 26 * 3600, 7200, 120, 2 * 86400
FAIR_SHARE = 0.1  # of each daily limit, per network per day: one visitor can never use up a model for everyone
NEURON_MARGIN = 0.97  # of Cloudflare's daily neurons: the rest is a safety margin
# An outage, not one visitor: failures (5xx, timeouts, no connection) from this many different networks within a minute
# pause the model for this long, and from BREAKER_NETWORKS pause its whole provider (the circuit breaker).
OUTAGE_NETWORKS, OUTAGE_PAUSE = 2, 30
BREAKER_NETWORKS, BREAKER_PAUSE = 3, 60
CALLER: contextvars.ContextVar[str] = contextvars.ContextVar("caller", default="")  # set per request in api/index.py
DEADLINE: contextvars.ContextVar[float] = contextvars.ContextVar("deadline", default=0.0)  # monotonic; 0 = none


def time_left() -> float | None:
    """Seconds left before this request must be answered (the function is stopped at 60 s), or None without a deadline."""
    deadline = DEADLINE.get()
    return deadline - time.monotonic() if deadline else None

# What a script costs: Upstash bills one command for the EVAL and one more for every redis.call inside it (its billing
# page), and the free plan stops at 500,000 a month. Until 28 Dec 2026 a booking read, wrote and dated each counter with
# a call of its own, 18 to 27 commands before a model was asked, and again for every model that had no room; 90% of
# December's were gone on the 24th, most of them on CI's evals. So a script reads all its keys in one MGET and writes
# them in one MSETEX, however many there are, and one booking looks at several models: 3 commands to book, 3 to
# correct.

# put({key, value, ...}, option...): writes them all in one command, MSETEX. A Redis that doesn't know it (it came with
# 8.4) gets a SET for each instead: the same result, at the old price.
PUT = """
local function put(kv, ...)
  local command = {string.format('%.0f', #kv / 2), unpack(kv)}
  for _, option in ipairs({...}) do command[#command + 1] = option end
  local reply = redis.pcall('MSETEX', unpack(command))
  if type(reply) == 'table' and reply.err then
    for i = 1, #kv, 2 do redis.call('SET', kv[i], kv[i + 1], ...) end
  end
end
local function sum(now, amount) return string.format('%.0f', tonumber(now or '0') + tonumber(amount)) end
"""
# Reserve: books the first of the models given, in their order, that has room under every limit; all or nothing.
# KEYS = for each model: its pause flag, its provider's, then its counters. ARGV = for each model: how many counters, then
# amount, limit (0 = just count it) and ttl for each of them.
# Returns a code for each model looked at: 1 = booked (always the last one), 0 = paused, n >= 3 = the counter (the n-th
# of that model's keys) that had no room. The counters are all written with the longest ttl among them: a minute's
# counter that stays a day is never read again, and one write is one command.
RESERVE = PUT + """
local now, key, arg, codes = redis.call('MGET', unpack(KEYS)), 0, 1, {}
while key < #KEYS do
  local n, code = tonumber(ARGV[arg]), 1
  if now[key + 1] or now[key + 2] then code = 0 end
  for i = 1, code == 1 and n or 0 do
    local amount, limit = tonumber(ARGV[arg + i * 3 - 2]), tonumber(ARGV[arg + i * 3 - 1])
    if limit > 0 and tonumber(now[key + 2 + i] or '0') + amount > limit then code = i + 2 break end
  end
  codes[#codes + 1] = code
  if code == 1 then
    local kv, life = {}, 0
    for i = 1, n do
      kv[i * 2 - 1], kv[i * 2] = KEYS[key + 2 + i], sum(now[key + 2 + i], ARGV[arg + i * 3 - 2])
      life = math.max(life, tonumber(ARGV[arg + i * 3]))
    end
    put(kv, 'EX', string.format('%.0f', life))
    break
  end
  key, arg = key + 2 + n, arg + 1 + n * 3
end
return codes
"""
# Adjust: add ARGV[i] (may be negative) to KEYS[i] — corrects a reservation to the real usage, or refunds it.
# Counters that already expired are left alone (so nothing is re-created without an expiry); the others keep theirs.
ADJUST = PUT + """
local now, kv = redis.call('MGET', unpack(KEYS)), {}
for i = 1, #KEYS do
  if now[i] then kv[#kv + 1] = KEYS[i] kv[#kv + 1] = sum(now[i], ARGV[i]) end
end
if #kv > 0 then put(kv, 'KEEPTTL') end
return 1
"""
# Pause: SET KEYS[1] for ARGV[1] seconds, unless it is already paused for longer (an hour-long "quota gone" pause is
# never cut short by a 30-second outage pause).
PAUSE = "if redis.call('TTL', KEYS[1]) < tonumber(ARGV[1]) then redis.call('SET', KEYS[1], '1', 'EX', ARGV[1]) end return 1"
# Raise: KEYS[i] = max(KEYS[i], value) — syncs a counter to the provider's own count (never lowers it).
# ARGV = value, ttl for each key.
RAISE = """
local now = redis.call('MGET', unpack(KEYS))
for i = 1, #KEYS do
  if tonumber(now[i] or '0') < tonumber(ARGV[i * 2 - 1]) then redis.call('SET', KEYS[i], ARGV[i * 2 - 1], 'EX', ARGV[i * 2]) end
end
return 1
"""
# Adds field/amount pairs, ARGV[from] onward, to the hash KEYS[1]: two commands however many fields.
ADD_FIELDS = """
local function add(from)
  local fields, sums = {}, {}
  for i = from, #ARGV, 2 do fields[#fields + 1] = ARGV[i] end
  local now = redis.call('HMGET', KEYS[1], unpack(fields))
  for i, field in ipairs(fields) do
    sums[#sums + 1] = field
    sums[#sums + 1] = string.format('%.0f', tonumber(now[i] or '0') + tonumber(ARGV[from + i * 2 - 1]))
  end
  redis.call('HSET', KEYS[1], unpack(sums))
end
"""
# Session: adds each field/amount pair to KEYS[1]; one answer per model in KEYS[2]. ARGV = ttl, model, f1, a1, ...
SESSION = ADD_FIELDS + """
add(3)
redis.call('EXPIRE', KEYS[1], ARGV[1])
if ARGV[2] ~= '' then redis.call('HINCRBY', KEYS[2], ARGV[2], 1) redis.call('EXPIRE', KEYS[2], ARGV[1]) end
return 1
"""

_memory: dict[str, tuple[int, float]] = {}  # key -> (value, expires_at)
_hashes: dict[str, dict[str, int]] = {}
_redis = None


def _client():
    global _redis
    if _redis is None:
        url = env("UPSTASH_REDIS_REST_URL") or env("KV_REST_API_URL")
        token = env("UPSTASH_REDIS_REST_TOKEN") or env("KV_REST_API_TOKEN")
        if url and token:
            from upstash_redis.asyncio import Redis

            _redis = Redis(url=url, token=token)
        else:
            _redis = False
    return _redis or None


async def _run(script: str, keys: list[str], args: list) -> int | list[int] | None:
    """Runs a script on Redis; None if Redis isn't configured or failed (the caller falls back to memory)."""
    redis = _client()
    if not redis:
        return None
    try:
        reply = await redis.eval(script, keys=keys, args=[str(a) for a in args])
        return [int(x) for x in reply] if isinstance(reply, list) else int(reply)
    except Exception as err:
        print(f"[usage] redis failed, using memory: {err}")
        return None


def _get(key: str) -> int:
    value, expires = _memory.get(key, (0, 0))
    return value if expires > time.time() else 0


def _add(key: str, amount: int, ttl: int = DAY_TTL, create: bool = True) -> None:
    value, expires = _memory.get(key, (0, 0))
    alive = expires > time.time()
    if alive or create:
        _memory[key] = ((value if alive else 0) + amount, expires if alive else time.time() + ttl)


# ── reserve → call → settle ─────────────────────────────────────────────────

@dataclass
class Reservation:
    keys: list[str]
    amounts: list[int]
    token_keys: list[int]  # positions of the token counters (corrected after the call)
    neuron_keys: list[int]


def _counters(m: FreeModel, tokens: int, neurons: int, paced: bool = True) -> tuple[list[tuple[str, int, int, int, str]], list[int], list[int]]:
    """Every counter this call touches: (key, amount, limit, ttl, window). Limit 0 = just count it.
    paced=False still counts the hourly use but doesn't enforce it (pacing only decides the order of models). A window
    that can never refuse and that nobody reads is not counted: the hours of a model with no daily limit, and the
    minute's requests of one with no limit on them (NVIDIA's models have neither)."""
    now = time.time()
    minute, hour, day = int(now // 60), int(now // 3600), time.strftime("%Y-%m-%d", time.gmtime(now))
    hourly = lambda daily: math.ceil(daily / 24 * PACE) if daily and paced else 0  # noqa: E731 — pacing
    share = lambda daily: max(1, int(daily * FAIR_SHARE))  # noqa: E731 — this network's part of a daily limit
    n, who = m.name, CALLER.get()
    c = [(f"use:{n}:req:{minute}", 1, m.rpm, MINUTE_TTL, "minute")] if m.rpm else []
    c += [(f"use:{n}:tok:{minute}", tokens, m.tpm, MINUTE_TTL, "minute")]
    c += [(f"use:{n}:req:h{hour}", 1, hourly(m.rpd), HOUR_TTL, "hour")] if m.rpd else []
    c += [(f"use:{n}:tok:h{hour}", tokens, hourly(m.tpd), HOUR_TTL, "hour")] if m.tpd else []
    c += [
        (f"use:{n}:req:{day}", 1, m.rpd, DAY_TTL, "day"),
        (f"use:{n}:tok:{day}", tokens, m.tpd, DAY_TTL, "day"),
    ]
    if who:  # fair share (only for real visitors: the gateway always says who; evals and local runs don't)
        c += [(f"use:{n}:req:{day}:{who}", 1, share(m.rpd), DAY_TTL, "share")] if m.rpd else []
        c += [(f"use:{n}:tok:{day}:{who}", tokens, share(m.tpd), DAY_TTL, "share")] if m.tpd else []
    pool = PROVIDER_LIMITS.get(m.provider, {})
    if "rpm" in pool:  # a per-account requests-a-minute cap that every model of the provider shares
        c += [(f"use:{m.provider}:req:{minute}", 1, pool["rpm"], MINUTE_TTL, "minute")]
    if "rpd" in pool:
        c += [(f"use:{m.provider}:req:{day}", 1, pool["rpd"], DAY_TTL, "day"),
              (f"use:{m.provider}:req:h{hour}", 1, hourly(pool["rpd"]), HOUR_TTL, "hour")]
        if who:
            c += [(f"use:{m.provider}:req:{day}:{who}", 1, share(pool["rpd"]), DAY_TTL, "share")]
    if "neurons_day" in pool:
        daily = int(pool["neurons_day"] * NEURON_MARGIN)
        c += [(f"use:{m.provider}:neu:{day}", neurons, daily, DAY_TTL, "day"),
              (f"use:{m.provider}:neu:h{hour}", neurons, hourly(daily), HOUR_TTL, "hour")]
        if who:
            c += [(f"use:{m.provider}:neu:{day}:{who}", neurons, share(daily), DAY_TTL, "share")]
    tokens_at = [i for i, x in enumerate(c) if ":tok:" in x[0]]
    neurons_at = [i for i, x in enumerate(c) if ":neu:" in x[0]]
    return c, tokens_at, neurons_at


async def reserve(m: FreeModel, tokens: int, neurons: int = 0, paced: bool = True) -> tuple[Reservation | None, str]:
    """Atomically books one call of ~`tokens` tokens. Returns (reservation, "") or (None, why: paused/minute/hour/day/share)."""
    counters, tokens_at, neurons_at = _counters(m, tokens, neurons, paced)
    pauses = [f"paused:{m.name}", f"paused:provider:{m.provider}"]
    keys = [k for k, *_ in counters]
    args = [v for _, amount, limit, ttl, _ in counters for v in (amount, limit, ttl)]
    codes = await _run(RESERVE, pauses + keys, [len(keys), *args])
    result = codes[0] if codes else None
    if result is None:  # memory: same logic (no await between the check and the update, so it's atomic too)
        if any(_get(p) for p in pauses):
            result = 0
        else:
            blocked = next((i for i, (k, amount, limit, *_) in enumerate(counters) if limit and _get(k) + amount > limit), None)
            if blocked is None:
                for k, amount, _, ttl, _ in counters:
                    _add(k, amount, ttl)
                result = 1
            else:
                result = blocked + 3
    if result == 1:
        return Reservation(keys, [x[1] for x in counters], tokens_at, neurons_at), ""
    return None, "paused" if result == 0 else counters[result - 3][4]


async def _adjust(keys: list[str], deltas: list[int]) -> None:
    pairs = [(k, d) for k, d in zip(keys, deltas) if d]
    if pairs and await _run(ADJUST, [k for k, _ in pairs], [d for _, d in pairs]) is None:
        for k, d in pairs:
            _add(k, d, create=False)


async def settle(r: Reservation, tokens: int, neurons: int = 0) -> None:
    """Corrects the booked tokens/neurons to what the provider actually counted."""
    deltas = [0] * len(r.keys)
    for i in r.token_keys:
        deltas[i] = tokens - r.amounts[i]
    for i in r.neuron_keys:
        deltas[i] = neurons - r.amounts[i]
    await _adjust(r.keys, deltas)


async def refund(r: Reservation) -> None:
    """Gives the whole booking back (the call failed before using anything)."""
    await _adjust(r.keys, [-a for a in r.amounts])


def _day_key(m: FreeModel, what: str) -> str:
    """A model's own counter for today, as _counters names it: "req" requests, "tok" tokens."""
    return f"use:{m.name}:{what}:{time.strftime('%Y-%m-%d', time.gmtime())}"


async def sync_groq(m: FreeModel, headers: dict) -> None:
    """Groq reports its exact remaining quota in response headers; raise our counters to match (never lower them)."""
    try:
        used_today = int(headers["x-ratelimit-limit-requests"]) - int(headers["x-ratelimit-remaining-requests"])
        used_minute = int(headers["x-ratelimit-limit-tokens"]) - int(headers["x-ratelimit-remaining-tokens"])
    except (KeyError, ValueError):
        return
    keys = [_day_key(m, "req"), f"use:{m.name}:tok:{int(time.time() // 60)}"]  # requests today, tokens this minute
    if await _run(RAISE, keys, [used_today, DAY_TTL, used_minute, MINUTE_TTL]) is None:
        for k, v in zip(keys, (used_today, used_minute)):
            if _get(k) < v:
                _add(k, v - _get(k))


async def sync_day(m: FreeModel, tokens: int = 0, requests: int = 0) -> None:
    """A provider told us its exact daily use (Groq's 429 message): raise today's counters to match."""
    pairs = [(k, v) for k, v in ((_day_key(m, "tok"), tokens), (_day_key(m, "req"), requests)) if v]
    if not pairs:
        return
    if await _run(RAISE, [k for k, _ in pairs], [x for _, v in pairs for x in (v, DAY_TTL)]) is None:
        for k, v in pairs:
            if _get(k) < v:
                _add(k, v - _get(k))


# ── pauses and circuit breaker ──────────────────────────────────────────────

async def pause(key: str, seconds: int) -> None:
    """Pauses a model or provider for everyone (`paused:<model>`, `paused:provider:<provider>`), never shortening a
    longer pause already set."""
    seconds = max(1, int(seconds))
    if await _run(PAUSE, [key], [seconds]) is None:
        _, expires = _memory.get(key, (0, 0))
        _memory[key] = (1, max(expires, time.time() + seconds))


_failed: dict[str, tuple[set[str], float]] = {}  # memory fallback for the failure sets


async def failed_networks(what: str) -> int:
    """Records that `what` (a model or provider) just failed for this caller; returns how many DIFFERENT networks saw
    it fail this minute. One visitor's requests count once, however many they send."""
    key, who = f"fail:{what}:{int(time.time() // 60)}", CALLER.get() or "unknown"
    count = await _run("redis.call('SADD', KEYS[1], ARGV[1]) redis.call('EXPIRE', KEYS[1], 120) return redis.call('SCARD', KEYS[1])", [key], [who])
    if count is None:
        seen, expires = _failed.get(key, (set(), 0))
        seen = (seen if expires > time.time() else set()) | {who}
        _failed[key] = (seen, time.time() + MINUTE_TTL)
        count = len(seen)
    return count


async def provider_failed(provider: str) -> bool:
    """Circuit breaker: failures from BREAKER_NETWORKS different networks within a minute (an outage, not one visitor's
    requests) pause the whole provider for BREAKER_PAUSE seconds. True if it just tripped."""
    if await failed_networks(f"provider:{provider}") >= BREAKER_NETWORKS:
        await pause(f"paused:provider:{provider}", BREAKER_PAUSE)
        return True
    return False


def account_wide(provider: str, daily: bool) -> bool:
    """Is a rate limit (429) from this provider its whole account's? True when the provider's free limit of that kind
    is one pool shared by all its models (PROVIDER_LIMITS: OpenRouter's 50 requests a day, Cloudflare's neurons,
    NVIDIA's requests a minute): then every model of it would fail too, and the provider is paused, not the model."""
    limits = PROVIDER_LIMITS.get(provider, {})
    return bool(limits.get("rpd") or limits.get("neurons_day")) if daily else bool(limits.get("rpm"))


async def get_all(names: list[str]) -> dict[str, dict[str, int]]:
    """Today's and this minute's usage for each of these models (for the health endpoint): one Redis command for all."""
    now = time.time()
    minute, day = int(now // 60), time.strftime("%Y-%m-%d", time.gmtime(now))
    shown = ("req_day", "tok_day", "tok_min", "paused")
    keys = [k for n in names for k in (f"use:{n}:req:{day}", f"use:{n}:tok:{day}", f"use:{n}:tok:{minute}", f"paused:{n}")]
    redis = _client()
    values = None
    if redis and keys:
        try:
            values = [int(v or 0) for v in await redis.mget(*keys)]
        except Exception as err:
            print(f"[usage] redis read failed, using memory: {err}")
    if values is None:
        values = [_get(k) for k in keys]
    return {n: dict(zip(shown, values[i * 4:i * 4 + 4])) for i, n in enumerate(names)}


async def get(name: str) -> dict[str, int]:
    """Today's and this minute's usage for one model."""
    return (await get_all([name]))[name]


async def mark(key: str, seconds: int) -> None:
    """Notes that something happened (SET EX): `seen` answers whether it did within `seconds`."""
    redis = _client()
    if redis:
        try:
            await redis.set(key, "1", ex=seconds)
            return
        except Exception as err:
            print(f"[usage] redis mark failed: {err}")
    _memory[key] = (1, time.time() + seconds)


async def seen(key: str) -> bool:
    redis = _client()
    if redis:
        try:
            return bool(await redis.get(key))
        except Exception as err:
            print(f"[usage] redis read failed: {err}")
    return bool(_get(key))


async def claim(key: str, seconds: int) -> bool:
    """The first caller in `seconds` wins (SET NX): one instance does a job and the others skip it. Without Redis,
    this instance's memory decides."""
    redis = _client()
    if redis:
        try:
            return bool(await redis.set(key, "1", nx=True, ex=seconds))
        except Exception as err:
            print(f"[usage] redis claim failed: {err}")
    if _get(key):
        return False
    _add(key, 1, seconds)
    return True


_thin: tuple[float, bool] = (0.0, False)  # (checked at, answer) — this instance, once a minute


async def thin(models: list[FreeModel], share: float = 0.85) -> bool:
    """True when the day's quota behind every one of these models is at least `share` used: economy mode for
    everyone until the quotas reset. One Redis read per model, at most once a minute per instance."""
    global _thin
    if time.time() - _thin[0] < 60:
        return _thin[1]
    answer = bool(models)
    for m in models:
        if m.provider == "cloudflare":
            used, limit = (int(x) for x in (await pools())["cloudflare neurons"].split("/"))
            fraction = used / limit
        else:
            today = await get(m.name)
            fraction = max(today["tok_day"] / m.tpd if m.tpd else 0.0, today["req_day"] / m.rpd if m.rpd else 0.0)
        if fraction < share:
            answer = False
            break
    _thin = (time.time(), answer)
    return answer


async def pools() -> dict[str, str]:
    """Today's use of the providers' shared free pools, e.g. {"cloudflare neurons": "1840/10000"}."""
    day = time.strftime("%Y-%m-%d", time.gmtime())
    shown = {"openrouter requests": (f"use:openrouter:req:{day}", PROVIDER_LIMITS["openrouter"]["rpd"]),
             "cloudflare neurons": (f"use:cloudflare:neu:{day}", PROVIDER_LIMITS["cloudflare"]["neurons_day"])}
    redis = _client()
    values = None
    if redis:
        try:
            values = await redis.mget(*[k for k, _ in shown.values()])
        except Exception as err:
            print(f"[usage] redis read failed, using memory: {err}")
    values = values or [_get(k) for k, _ in shown.values()]
    return {name: f"{int(v or 0)}/{limit}" for (name, (_, limit)), v in zip(shown.items(), values)}


# ── per-visit totals (one visit = one browser tab; shown in the Sessions sheet) ──

async def add_to_session(session_id: str, counts: dict[str, int], model: str = "") -> None:
    """Adds one LLM call's numbers (tokens, latency, level…) to a visit's running totals."""
    if not session_id:
        return
    key, models = f"sess:{session_id}", f"sess:{session_id}:models"
    args = [SESSION_TTL, model, *[v for field, amount in counts.items() for v in (field, amount)]]
    if await _run(SESSION, [key, models], args) is None:
        totals = _hashes.setdefault(key, {})
        for field, amount in counts.items():
            totals[field] = totals.get(field, 0) + amount
        if model:
            per_model = _hashes.setdefault(models, {})
            per_model[model] = per_model.get(model, 0) + 1


async def session(session_id: str) -> tuple[dict[str, int], dict[str, int]]:
    """A visit's totals, and how many answers each model gave."""
    key, models = f"sess:{session_id}", f"sess:{session_id}:models"
    redis = _client()
    if redis:
        try:
            totals, per_model = await redis.hgetall(key), await redis.hgetall(models)
            return {k: int(v) for k, v in (totals or {}).items()}, {k: int(v) for k, v in (per_model or {}).items()}
        except Exception as err:
            print(f"[usage] redis read failed, using memory: {err}")
    return dict(_hashes.get(key, {})), dict(_hashes.get(models, {}))


# ── named counters kept together (the judge's shadow tallies) ───────────────

TALLY = ADD_FIELDS + "add(2) redis.call('EXPIRE', KEYS[1], ARGV[1]) return 1"


async def tally(key: str, counts: dict[str, int], ttl: int = 40 * 86400) -> None:
    """Adds to several named counters under one key: four Redis commands however many counters."""
    if not counts:
        return
    if await _run(TALLY, [key], [ttl, *[v for name, amount in counts.items() for v in (name, amount)]]) is None:
        bucket = _hashes.setdefault(key, {})
        for name, amount in counts.items():
            bucket[name] = bucket.get(name, 0) + amount


async def tallies(key: str) -> dict[str, int]:
    """The counters under `key`, as `tally` left them."""
    redis = _client()
    if redis:
        try:
            return {k: int(v) for k, v in (await redis.hgetall(key) or {}).items()}
        except Exception as err:
            print(f"[usage] redis read failed, using memory: {err}")
    return dict(_hashes.get(key, {}))
