"""The agent's side of the model gateway (cloudflare/gateway/worker.ts): one OpenAI-compatible door to the free models.

With GATEWAY_URL and GATEWAY_KEY set, router.run hands every call that names a role to the gateway, which picks the
model, books its free budget (in the same counters as the direct path, usage.py), falls through on errors and enforces
the reply's contract. The agent only says WHAT it needs (a role: writer-L1/L2/L3, planner, checker, summary), HOW the
reply must start (contract), how long it can wait (x-deadline-ms) and whose network asks (x-caller), never which model.
GATEWAY=off, or no GATEWAY_URL, keeps the direct path (router.py calling providers itself): the agent is the same
either way.

What a failed gateway call means (fault):
  - "down": the gateway could not be reached, or failed itself (a 5xx that is not its own "busy", Cloudflare's 429 for
    a Worker over its daily requests). This instance calls providers directly for a minute: the chat never stops on
    the gateway.
  - "config": the gateway refused the request (a 4xx: wrong key, unknown role, a bad header). That is a configuration
    error, not an outage: it is reported to Sentry and fails CI, and the call is not quietly moved to the direct path,
    which would hide it behind a different agent (no reply check, different keys).
  - "timeout": no answer in the time this request had. Busy for this request only: one slow call never moves every
    visitor of the instance off the gateway.
  - "busy": the gateway's own 503: every model of the role is busy, out of free budget, or out of time.
  - "cut": the answer broke off mid-stream (the gateway says so in the stream). A part is never taken for the whole.
"""

import time

import openai
import sentry_sdk
from langchain_openai import ChatOpenAI

from .config import env

DOWN_FOR = 60  # seconds this instance calls providers directly after the gateway itself failed
REPORT_EVERY = 600  # seconds between two Sentry reports of a configuration error (each would be the same report)
TEMPERATURE = 0.3  # as the direct path (llm.py): the models were benchmarked at it
PINS = {"writer": "GATEWAY_WRITER", "checker": "GATEWAY_CHECKER"}  # evals only: every call of the role to one model
_down_until = 0.0
_reported_at = 0.0


class Misconfigured(RuntimeError):
    """The gateway refused the agent's request (CI stops on it: every result after it would measure nothing)."""


def enabled() -> bool:
    return bool(env("GATEWAY_URL") and env("GATEWAY_KEY")) and env("GATEWAY").lower() != "off" and time.time() >= _down_until


def pinned(role: str) -> str:
    """The one registry model an eval pins this role to (GATEWAY_WRITER for the writers, GATEWAY_CHECKER for the
    grounding check), or "": the gateway measures that model alone (x-only-model), so per-model numbers mean what they say."""
    variable = PINS.get(role.split("-")[0])
    return env(variable) if variable else ""


def ascii_regex(pattern: str) -> str:
    """A regex as an HTTP header can carry it: headers are ASCII, so every other character is written \\uXXXX (a pair of
    them past U+FFFF), which the Worker's RegExp reads as the same character. The decline lines carry curly quotes."""
    out = []
    for ch in pattern:
        cp = ord(ch)
        if cp < 128:
            out.append(ch)
        elif cp <= 0xFFFF:
            out.append(f"\\u{cp:04x}")
        else:
            cp -= 0x10000
            out.append(f"\\u{0xD800 + (cp >> 10):04x}\\u{0xDC00 + (cp & 0x3FF):04x}")
    return "".join(out)


def client(role: str, max_tokens: int, timeout: float, contract: str | None = None, exclude: list[str] | None = None,
           caller: str = "") -> ChatOpenAI:
    """timeout: how long this call may take; the gateway is told (x-deadline-ms) and answers "busy" before it runs out.
    exclude: models (as "provider/model") the gateway must not use: a second opinion asks a different one.
    caller: the visitor's network (hashed): the gateway books that network's fair share of each daily limit."""
    headers = {"x-deadline-ms": str(int(timeout * 1000))}
    if contract:
        headers["x-contract-first-line"] = ascii_regex(contract)
    if exclude:
        headers["x-exclude-model"] = ",".join(exclude)
    if caller:
        headers["x-caller"] = caller
    if env("GATEWAY_SHARE"):  # CI: may fill only this share of each model's free daily limits; the visitors keep the rest
        headers["x-budget-share"] = env("GATEWAY_SHARE")
    if only := pinned(role):
        headers["x-only-model"] = only
    return ChatOpenAI(
        base_url=env("GATEWAY_URL"),
        api_key=env("GATEWAY_KEY"),
        model=f"dumbledore/{role}",
        max_tokens=max_tokens,
        temperature=TEMPERATURE,
        timeout=timeout,
        max_retries=0,  # the gateway already walked the whole pool
        stream_usage=True,
        include_response_headers=True,
        default_headers=headers,
    )


def fault(err: Exception) -> tuple[str, dict]:
    """What a failed gateway call means (see the module doc), and the gateway's own error body if it sent one."""
    body = getattr(err, "body", None)
    said = (body.get("error", body) if isinstance(body, dict) else None) or {}
    said = said if isinstance(said, dict) else {}
    if isinstance(err, openai.APITimeoutError):  # before APIConnectionError: a timeout is one of those too
        return "timeout", said
    if isinstance(err, openai.APIConnectionError):
        return "down", said
    status = getattr(err, "status_code", None)
    if status is None:
        # An error event inside the stream (the gateway's own "cut", or a provider's error it passed on): the answer
        # broke off. Anything else raised while streaming is no answer from a working gateway either.
        return ("cut", said) if isinstance(err, openai.APIError) else ("down", said)
    if status == 503 and said.get("type") == "gateway":
        return "busy", said
    if 400 <= status < 500 and status != 429:
        return "config", said
    return "down", said  # a 5xx of the Worker or of Cloudflare, or Cloudflare's 429 for a Worker over its daily requests


def unreachable(why: str) -> None:
    """The gateway itself failed (not a busy pool): call providers directly for a minute."""
    global _down_until
    _down_until = time.time() + DOWN_FOR
    print(f"[gateway] failed ({why}): calls go direct for {DOWN_FOR}s")


def misconfigured(why: str) -> None:
    """The gateway refused the request: report it (at most every REPORT_EVERY seconds per instance: Sentry's free plan
    counts events), and stop a CI run on it."""
    global _reported_at
    print(f"[gateway] refused the request ({why}): a configuration error (key, role or header), not an outage")
    if time.time() - _reported_at >= REPORT_EVERY:
        _reported_at = time.time()
        sentry_sdk.capture_message(f"The model gateway refused the agent's request: {why}", level="error")
    if env("CI"):
        raise Misconfigured(why)
