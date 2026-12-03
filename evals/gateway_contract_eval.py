"""Measures each free model on the gateway's two contracts and writes what it finds as the gateway's routing data:
cloudflare/gateway/capabilities.json. Run with the gateway up (npm run gateway:dev, or GATEWAY_URL set):

    python -m evals.gateway_contract_eval            (npm run gateway:contracts)
    python -m evals.gateway_contract_eval groq-20b   only these models

Each model is asked alone (x-only-model), streaming, as the agent asks (router.via_gateway streams every call):
    tools        given search_site and a question that needs it, does it make a real tool call? (a call typed out
                 as text is refused by the gateway, so it fails here)
    first_line   does its reply start the way the agent's contract says (agent.loop.REPLY_START, the regex the agent
                 sends: the hidden "BRIEF: … | SHOW: …" line, the refusal, or the care mark)? The gateway enforces it.
Up to TRIES samples per contract. Only a sample the model answered counts: a timeout, a 429 or a 5xx says nothing
about the contract. A model keeps a contract when it kept it in at least half of the samples it answered; less marks
it false, and the gateway stops asking it for that contract; none answered leaves it unmarked (the gateway still asks
it, and checks every reply). Every reply that broke a contract is kept in cloudflare/gateway/contract-replies.json, so
a "false" can be read, not just believed. Nothing here is a hand-written rule about a model: the measurement decides.
"""

import asyncio
import json
import statistics
import sys
import time
from pathlib import Path

import httpx

from agent.config import env
from agent.loop import REPLY_START

ROOT = Path(__file__).resolve().parent.parent
ROUTES = json.loads((ROOT / "cloudflare/gateway/routes.json").read_text(encoding="utf-8"))
OUT = ROOT / "cloudflare/gateway/capabilities.json"
REPLIES = ROOT / "cloudflare/gateway/contract-replies.json"
TRIES = 5
DECIDED = TRIES // 2 + 1  # this many samples kept, or broken, decide a contract: no need to ask more
BROKE = {"first line broke the contract", "tool call written as text", "empty reply"}  # the gateway's words for it

SEARCH = {"type": "function", "function": {
    "name": "search_site", "description": "Search Rishabh's portfolio site for one topic; returns passages.",
    "parameters": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}}}
TOOLS_ASK = [
    {"role": "system", "content": "You answer questions about Rishabh Hota from his portfolio site. You know nothing about "
                                  "him yourself: call search_site before answering."},
    {"role": "user", "content": "Which of his projects used LangGraph?"},
]
LINE_ASK = [
    {"role": "system", "content": "You are Dumbledore, the agent on Rishabh Hota's portfolio. Every reply starts with one "
                                  "hidden line, exactly: BRIEF: <what the visitor is deciding, under 10 words> | SHOW: "
                                  "<a page path, stay, or book>. Then the reply, in two sentences."},
    {"role": "user", "content": "Can I book a call with him about a RAG project?"},
]


class Refused(RuntimeError):
    """The gateway refused the request itself (a wrong key, an unknown model): nothing can be measured."""


async def ask(client: httpx.AsyncClient, name: str, messages: list, tools: list | None, contract: str | None) -> tuple[str, int, str]:
    """One sample: ("kept" | "broke" | "no answer", ms, what the model wrote or why there was no answer)."""
    headers = {"authorization": f"Bearer {env('GATEWAY_KEY')}", "x-only-model": name, "x-deadline-ms": "55000"}
    if contract:
        headers["x-contract-first-line"] = contract
    body = {"model": "dumbledore/writer-L2", "messages": messages, "max_tokens": 200, "stream": True,
            **({"tools": tools} if tools else {})}
    started = time.perf_counter()
    ms = lambda: round((time.perf_counter() - started) * 1000)  # noqa: E731
    content, called = "", False
    try:
        async with client.stream("POST", f"{env('GATEWAY_URL')}/chat/completions", json=body, headers=headers, timeout=60) as res:
            if res.status_code != 200:
                try:
                    said = json.loads(await res.aread()).get("error") or {}
                except (ValueError, AttributeError):
                    said = {}  # not the gateway's JSON (a Cloudflare error page)
                if 400 <= res.status_code < 500:
                    raise Refused(f"HTTP {res.status_code}: {said.get('message', '')}")
                dropped = (said.get("dropped") or [{}])[0]
                if dropped.get("why") in BROKE:
                    return "broke", ms(), dropped.get("reply", "")
                return "no answer", ms(), dropped.get("why") or said.get("code") or f"HTTP {res.status_code}"
            async for line in res.aiter_lines():
                if not line.startswith("data:") or line.strip() == "data: [DONE]":
                    continue
                chunk = json.loads(line[5:])
                if chunk.get("error"):
                    return "no answer", ms(), f"broke off: {chunk['error'].get('message', '')}"
                delta = (chunk.get("choices") or [{}])[0].get("delta") or {}
                content += delta.get("content") or ""
                called |= bool(delta.get("tool_calls"))
    except httpx.HTTPError as err:
        return "no answer", ms(), type(err).__name__
    if tools and not called:
        return "broke", ms(), content  # answered without the tool call it needed
    return "kept", ms(), content


async def measure(client: httpx.AsyncClient, name: str, messages: list, tools: list | None, contract: str | None) -> dict:
    kept = broke = 0
    times, failing, silent = [], [], []
    for _ in range(TRIES):
        outcome, ms, said = await ask(client, name, messages, tools, contract)
        if outcome == "no answer":
            silent.append(said)
            if ms < 100 and len(silent) >= 2:
                break  # refused at once, twice: no key or no budget here right now
        else:
            times.append(ms)
            kept += outcome == "kept"
            broke += outcome == "broke"
            if outcome == "broke":
                failing.append(said[:400])
        if DECIDED in (kept, broke):
            break
        await asyncio.sleep(1.5)  # gentle on the free per-minute limits
    answered = kept + broke
    return {"kept": kept, "answered": answered, "failing": failing, "silent": silent,
            "median_ms": round(statistics.median(times)) if times else None}


async def main() -> int:
    if not (env("GATEWAY_URL") and env("GATEWAY_KEY")):
        print("Set GATEWAY_URL and GATEWAY_KEY (the gateway must be running).")
        return 1
    wanted = sys.argv[1:] or list(ROUTES["models"])
    found = json.loads(OUT.read_text(encoding="utf-8")) if OUT.exists() else {}
    replies = json.loads(REPLIES.read_text(encoding="utf-8")) if REPLIES.exists() else {}
    print(f"{'model':<26} {'tools':>7} {'first line':>11}   median ms")
    async with httpx.AsyncClient() as client:
        for name in wanted:
            try:
                results = {"tools": await measure(client, name, TOOLS_ASK, [SEARCH], None),
                           "first_line": await measure(client, name, LINE_ASK, None, REPLY_START)}
            except Refused as err:
                print(f"::error::the gateway refused the measurement ({err}): check GATEWAY_KEY and the model name")
                return 1
            row: dict = {"streamed": True, "measured": time.strftime("%Y-%m-%d")}
            for contract, r in results.items():
                if r["answered"]:
                    row[contract] = r["kept"] * 2 >= r["answered"]  # kept in at least half of what it answered
                    row[f"{contract}_passed"] = f"{r['kept']}/{r['answered']}"
            times = [r["median_ms"] for r in results.values() if r["median_ms"] is not None]
            if times:
                row["median_ms"] = round(statistics.median(times))
            else:
                # Never answered: no key here, no budget, or the model is not served. Left unmarked, the gateway still
                # asks it (and checks every reply) once it answers.
                row["unmeasured"] = "; ".join(sorted({s for r in results.values() for s in r["silent"]}))[:200] or "no answer"
            found[name] = row
            replies[name] = {c: r["failing"] for c, r in results.items() if r["failing"]} | {"measured": row["measured"]}
            print(f"{name:<26} {row.get('tools_passed', '-'):>7} {row.get('first_line_passed', '-'):>11}   {row.get('median_ms', '-'):>6}")
    OUT.write_text(json.dumps(found, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    REPLIES.write_text(json.dumps(replies, indent=1, sort_keys=True, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"\nwrote {OUT} ({len(found)} models) and the replies that broke a contract to {REPLIES}. Redeploy the gateway to use it.")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
