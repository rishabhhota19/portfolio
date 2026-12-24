"""Runs one LLM call on the free-model web: pick → reserve → call → settle, falling through until one answers.

For each candidate model (best first, see llm.py):
  1. build the prompt that fits it (fewer chunks / older turns dropped if needed — context shifting),
  2. reserve its budget atomically (usage.py) — skip it if it has no room,
  3. call it with a timeout, streaming the tokens,
  4. correct the reservation to the real token count (and sync to Groq's own count).
Errors never reach the visitor: a rate limit pauses that model (for as long as the provider says; the whole provider
when the limit is its account's), and repeated outages trip a breaker that skips the whole provider for a minute. If
every model is only out of *per-minute* budget, wait for the next minute once. Only when everything is out for the day
does it give up. A reply that stopped before its end (its token limit) is never returned: the next model answers.
"""

import asyncio
import re
import time
from dataclasses import dataclass
from typing import Any, Callable

from . import gateway, llm, usage
from .llm import FreeModel, Tier

MAX_WAIT = 20  # seconds we'll wait for per-minute limits to reset before giving up
MIN_CALL = 5  # seconds a model call needs at least; with less time left before the deadline, stop trying
NONE_LEFT_FOR = 60  # once no model in a pool could be booked for a caller, answer them "busy" this long without asking again
_none_left: dict[tuple, float] = {}  # (pool, caller) → until when; this instance only, costs no Redis commands to check


@dataclass
class Answer:
    text: str
    model: str
    tokens_in: int
    tokens_out: int
    cached: int  # input tokens the provider served from its prompt cache (Groq: free against its limits)
    depth: int  # how many models were skipped or failed before this one (0 = first choice)
    trimmed: bool  # context had to be shortened to fit
    tried: list[str]
    message: Any = None  # the whole reply, tool calls included (the agent loop reads them)

    @property
    def counted(self) -> int:
        """Tokens that count against the provider's free limits: Groq doesn't count prompt tokens from its cache."""
        return self.tokens_in - (self.cached if self.model.startswith("groq/") else 0) + self.tokens_out


def too_big(message: str) -> bool:
    """A 429 for this request alone ("Limit 8000, Requested 9500"): not the account being busy."""
    numbers = re.search(r"Limit (\d+),.*?Requested (\d+)", message)
    return bool(numbers) and int(numbers[2]) > int(numbers[1])


async def on_error(m: FreeModel, err: Exception) -> None:
    """What a failed call means for everyone else. Only the provider's own word (429: the account is limited) pauses a
    model straight away. Anything a single request could cause — too big, malformed, slow, a 5xx — skips the model for
    that request only, and pauses it for everyone only when several different networks see it fail (usage.py)."""
    status = getattr(err, "status_code", None)
    response = getattr(err, "response", None)
    retry_after = response.headers.get("retry-after") if response is not None else None
    if status in (400, 413, 422) or (status == 429 and too_big(str(err))):
        pass  # this request was too big or malformed for this model: skip it for this question only
    elif status == 429:
        seconds = 60
        message = str(err)
        daily = bool(re.search(r"per[ -]?day|daily", message, re.I))  # "per day", OpenRouter's "free-models-per-day"
        if daily:
            seconds = 3600  # daily quota gone: look again in an hour
            # Groq says exactly how much is used and when it frees up: "…tokens per day (TPD): Limit 200000,
            # Used 199835, Requested 1567. Please try again in 11m16s" → match our counter and pause just that long.
            if used := re.search(r"per day \((TPD|RPD)\): Limit \d+, Used (\d+)", message):
                await usage.sync_day(m, tokens=int(used[2]) if used[1] == "TPD" else 0, requests=int(used[2]) if used[1] == "RPD" else 0)
            if wait := re.search(r"try again in (?:(\d+)h)?(?:(\d+)m)?([\d.]+)s", message):
                seconds = int(wait[1] or 0) * 3600 + int(wait[2] or 0) * 60 + int(float(wait[3])) + 1
        elif retry_after:
            try:
                seconds = int(float(retry_after)) + 1  # the provider says exactly when to come back
            except ValueError:
                pass
        # The provider's whole account (OpenRouter's 50 a day, Cloudflare's neurons): every model of it would say the same.
        where = f"paused:provider:{m.provider}" if usage.account_wide(m.provider, daily) else f"paused:{m.name}"
        await usage.pause(where, min(seconds, 3600))
    elif status in (401, 403, 404, 410):  # bad key, or a model that is gone: every visitor would fail the same way
        if await usage.failed_networks(m.name) >= usage.OUTAGE_NETWORKS:
            await usage.pause(f"paused:{m.name}", 3600)
    else:  # 5xx, timeout, connection error
        if await usage.failed_networks(m.name) >= usage.OUTAGE_NETWORKS:
            await usage.pause(f"paused:{m.name}", usage.OUTAGE_PAUSE)
        if await usage.provider_failed(m.provider):
            print(f"[router] breaker: skipping {m.provider} for 60s")
    print(f"[router] {m.name} failed ({status or type(err).__name__}): {' '.join(str(err).split())[:140]}")


async def run(models: list[FreeModel], tier: Tier, prompt_for: Callable[[FreeModel], tuple[list, bool] | None],
              tools: list | None = None, role: str | None = None, contract: str | None = None,
              exclude: str = "", tool_choice: str | None = None, within: float | None = None,
              patient: bool = True) -> Answer | None:
    """Tries `models` in order; returns the first real answer, or None if every free model is out of budget.
    With `tools`, the models may call them: a reply of tool calls and no text counts as an answer too. With
    tool_choice="none" they see the tools and their results but must write.
    With a `role` and the gateway on (gateway.py), the gateway picks the model instead; `contract` is a regex the
    reply's first line must match (the gateway drops a model whose reply doesn't).
    `within`: the caller waits this many seconds and no longer: the gateway is told, and walks its pool in that time.
    `patient`: may the call wait for the next minute when every model is at its per-minute limit?"""
    patient = patient and within is None
    if role and gateway.enabled():
        answer = await via_gateway(tier, prompt_for, tools, role, contract, exclude, tool_choice, within, patient)
        if answer is not False:
            return answer  # an answer, or None: the gateway's pool is busy (asking the same models directly won't help)
    pool = (tuple(m.name for m in models), usage.CALLER.get())  # per caller: one visitor's request never blocks others
    if _none_left.get(pool, 0) > time.time():
        return None  # everything was used up a moment ago: don't spend ~2 Redis commands per model finding that out again
    tried: list[str] = []
    failed: set[str] = set()  # models that errored on this question: later passes don't try them again
    out_of_time = False
    # Pass 1 keeps every model within its hourly pace (so the best ones last all day); pass 2 ignores the pace
    # (still within the real per-minute and per-day limits); pass 3 waits for the per-minute limits to reset.
    for attempt, paced in enumerate((True, False, False)):
        if out_of_time:
            break
        if attempt == 2:
            wait = 60 - time.time() % 60 + 0.5
            left = usage.time_left()
            if not patient or not minute_limited or wait > MAX_WAIT or (left is not None and wait > left - MIN_CALL):
                break
            print(f"[router] every model is at its per-minute limit — waiting {wait:.0f}s")
            await asyncio.sleep(wait)
        minute_limited = False
        for depth, m in enumerate(models):
            if m.name in failed:
                continue
            left = usage.time_left()
            if left is not None and left < MIN_CALL:
                out_of_time = True  # answer "busy" in time rather than be cut off by the platform
                break
            built = prompt_for(m)
            if built is None:
                continue  # the conversation can't fit this model at all
            prompt, trimmed = built
            prompt_tokens = llm.estimate_tokens(prompt)
            booked = prompt_tokens + tier.max_tokens + m.thinking(tier.effort)
            reservation, why = await usage.reserve(m, booked, m.neurons_for(prompt_tokens, tier.max_tokens), paced)
            if reservation is None:
                minute_limited |= why == "minute"
                continue
            tried.append(m.name)
            reply = None  # chunks added up: the text and the response headers
            tokens_in = tokens_out = cached = 0  # largest count seen: providers repeat or accumulate usage across chunks
            # MIN_CALL is what the time left must allow, never a floor on the tier's own limit: the care check gives each
            # model 1.2 s so that a slow one leaves room for the next (it got 5 s until Dec 2026, past its whole cap).
            timeout = tier.timeout if left is None else min(tier.timeout, max(MIN_CALL, left - 2))
            client = m.client(tier.max_tokens, tier.effort, timeout)
            try:
                async for chunk in bound(client, tools, tool_choice).astream(prompt):
                    reply = chunk if reply is None else reply + chunk
                    chunk_in, chunk_out, chunk_cached = llm.tokens_used(chunk)
                    tokens_in, tokens_out, cached = max(tokens_in, chunk_in), max(tokens_out, chunk_out), max(cached, chunk_cached)
            except Exception as err:
                failed.add(m.name)
                if reply is None or not (reply.text.strip() or reply.tool_call_chunks):  # failed before answering: refund, move on
                    await usage.refund(reservation)
                else:  # broke off mid-answer: the tokens were spent, but a cut-off answer is never returned
                    counted = tokens_in - (cached if m.provider == "groq" else 0) + tokens_out
                    await usage.settle(reservation, counted or booked, m.neurons_for(tokens_in or prompt_tokens, tokens_out))
                await on_error(m, err)
                continue
            if reply is None:  # the stream ended without a single chunk
                await usage.refund(reservation)
                failed.add(m.name)
                print(f"[router] {m.name} sent nothing: the next model answers")
                continue
            # Groq doesn't count cached prompt tokens against its limits, so neither do we.
            counted = tokens_in - (cached if m.provider == "groq" else 0) + tokens_out
            await usage.settle(reservation, counted or booked, m.neurons_for(tokens_in or prompt_tokens, tokens_out))
            if m.provider == "groq":
                await usage.sync_groq(m, (reply.response_metadata or {}).get("headers") or {})
            if not finished(reply):
                failed.add(m.name)
                print(f"[router] {m.name} stopped before the end of its reply: the next model answers")
                continue
            if reply.text.strip() or (tools and reply.tool_calls):
                return Answer(reply.text, m.name, tokens_in, tokens_out, cached, depth, trimmed, tried, reply)
            failed.add(m.name)
            print(f"[router] {m.name} sent no words: the next model answers")
    if not tried and pool[1]:
        if len(_none_left) > 5000:
            _none_left.clear()
        _none_left[pool] = time.time() + NONE_LEFT_FOR
    return None


def bound(client, tools: list | None, tool_choice: str | None):
    """The client with the tools this call may use, if any."""
    if not tools:
        return client
    return client.bind_tools(tools, tool_choice=tool_choice) if tool_choice else client.bind_tools(tools)


def finished(reply) -> bool:
    """Did the reply end on its own? One cut by its token limit ("length") or by a filter is part of an answer, and
    is never kept as the whole one. A reply that names no reason counts as finished: not every provider sends one. Cloudflare
    and OpenRouter repeat the reason on several chunks, and LangChain joins them ("lengthlength")."""
    reason = str((reply.response_metadata or {}).get("finish_reason") or "")
    return "length" not in reason and "content_filter" not in reason


async def via_gateway(tier, prompt_for, tools, role: str, contract: str | None, exclude: str = "",
                      tool_choice: str | None = None, within: float | None = None, patient: bool = True) -> "Answer | None | bool":
    """One call through the gateway, which walks the role's pool itself (gateway.py says what its failures mean).
    The prompt is built once, for the widest model the gateway may pick (llm.window: its context, or its per-minute
    token cap): the gateway skips any model it does not fit, so the 64k-context models get the whole conversation and
    Groq's 8,000-a-minute cap trims nobody else's. The gateway is told the time left (it answers "busy" before it runs
    out), and a reply that broke off or stopped at its token limit is never kept: the gateway is asked once more,
    without that model. False when the gateway itself failed: the caller goes direct."""
    excluded = [exclude] if exclude else []
    names = [only] if (only := gateway.pinned(role)) else [n for n in llm.pool(role) if llm.M[n].name not in excluded]
    widest = max((llm.M[n] for n in names if n in llm.M), key=llm.window, default=None)
    built = prompt_for(widest) if widest else None
    if built is None:
        return None
    prompt, trimmed = built
    waited = retried = False
    while True:
        left = usage.time_left()
        if left is not None and left < MIN_CALL:
            print(f"[router] gateway: {role} out of time")
            return None  # answer "busy" in time rather than be cut off by the platform, as the direct path does
        timeout = within or (tier.timeout * 2 if left is None else min(tier.timeout * 2, left - 2))
        client = gateway.client(role, tier.max_tokens, timeout, contract, excluded, usage.CALLER.get())
        reply = None
        tokens_in = tokens_out = cached = 0
        try:
            async for chunk in bound(client, tools, tool_choice).astream(prompt):
                reply = chunk if reply is None else reply + chunk
                chunk_in, chunk_out, chunk_cached = llm.tokens_used(chunk)
                tokens_in, tokens_out, cached = max(tokens_in, chunk_in), max(tokens_out, chunk_out), max(cached, chunk_cached)
        except Exception as err:
            why, said = gateway.fault(err)
            if reply is not None and why in ("down", "timeout"):
                why = "cut"  # the gateway answered and the stream then broke: a cut answer, not a gateway outage
            status = getattr(err, "status_code", None) or type(err).__name__
            if why == "down":
                gateway.unreachable(str(status))
                return False
            if why == "config":
                gateway.misconfigured(f"HTTP {status}: {said.get('message', '')}"[:200])
                return None
            headers = ((reply.response_metadata or {}).get("headers") or {}) if reply is not None else {}
            if why == "cut" and not retried and (model := said.get("model") or headers.get("x-dumbledore-model")):
                retried = True
                excluded.append(model)
                print(f"[router] gateway: {model} broke off mid-answer — asking once more without it")
                continue
            # code "minute": a model was only at its per-minute limit. Wait for the minute to turn and ask once more,
            # as the direct path's third pass does (without it, 10 of CI's scope questions got no model, 27 Nov).
            wait = 60 - time.time() % 60 + 0.5
            longest = MAX_WAIT if left is not None else 61  # a visitor waits at most MAX_WAIT; a run with no deadline, a minute
            if why == "busy" and said.get("code") == "minute" and patient and not waited and wait <= longest \
                    and (left is None or wait <= left - MIN_CALL):
                waited = True
                print(f"[router] gateway: {role} at its per-minute limits — waiting {wait:.0f}s")
                await asyncio.sleep(wait)
                continue
            print(f"[router] gateway: {role} {why}" + (f" ({said['code']})" if said.get("code") else ""))
            return None  # busy, or no answer in this request's time: busy for this request only
        if reply is None:
            return None
        headers = (reply.response_metadata or {}).get("headers") or {}
        model = headers.get("x-dumbledore-model", f"gateway/{role}")
        if not finished(reply):
            if retried:
                return None
            retried = True
            excluded.append(model)
            print(f"[router] gateway: {model} stopped before the end of its reply — asking once more without it")
            continue
        if not (reply.text.strip() or (tools and reply.tool_calls)):
            return None
        tried = [t for t in headers.get("x-dumbledore-tried", "").split(",") if t]
        return Answer(reply.text, model, tokens_in, tokens_out, cached, max(0, len(tried) - 1), trimmed, tried, reply)
