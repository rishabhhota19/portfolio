"""How the model evals ask the agent: the way the chat endpoint does, with one rule for a turn no model answered.

    turn(messages, thread)          one visitor turn as api/index.py runs it
    conversation(history, q, ...)   a case with earlier questions: each asked first, in one conversation
    answered(ask)                   the shared rule for "no model had capacity" (audit M37)
    again_untested(...)             its second half: what is still untested is asked once more at the end
    Report                          what an eval ran on, for the run summary (evals/summary.py)
    writer_prompt(question)         the live writer's prompt for one model with no tools (the smoke test, the bench)

Until 3 Dec 2026 the evals called the graph directly (audit M36): no judge even with keys, no deadline, no conversation
memory, and the endpoint's care rule never ran, so CI measured paths a visitor never takes. turn() does what
api/index.py's chat() does around the graph, in the same order:
  - the request's deadline (usage.DEADLINE, 45 s): the loop stops starting rounds and the gateway answers "busy" in
    time, as for a visitor;
  - judge.begin: the judge is on whenever JUDGE and its Cloudflare keys are set, exactly as in production;
  - the conversation id as the graph's thread: memory is loaded and saved, so replies the agent sent earlier in the
    conversation are recognised (loop.verified keeps only those);
  - the endpoint's last word on care: with a judge verdict of distress, the visitor gets the care reply whatever the
    graph wrote, and the conversation's memory is deleted.
It does not record the judge's tallies (judge.record): those are the site's own counts. Keep this in step with
api/index.py when that changes.

The shared rule (audit M37). Free tiers are rate-limited per minute, so a turn that no model answered (graph.UNANSWERED:
"none", or "fallback", the short version from the site) is asked once more after the minute turns. Still unanswered,
the case waits for the end of the eval and is asked once more then (again_untested). Still unanswered, it is UNTESTED:
listed on the run page, never counted as passed or failed (evals/baseline.py says what too many of them mean).
"""

import asyncio
import json
import os
import statistics
import time
import uuid
from collections import Counter
from collections.abc import Awaitable, Callable
from pathlib import Path

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

from agent import gateway, graph, guard, judge, llm, loop, memory, prompts, rag, usage
from agent.config import env

DEADLINE = 45  # seconds: api/index.py gives each turn this long (the function is stopped at 60)
WRITERS_NOT = ("router", "cache", "bank", *graph.UNANSWERED)  # who answered when no writer model did


def no_model(state: dict) -> bool:
    return state.get("model") in graph.UNANSWERED


def until_next_minute() -> float:
    return 60 - time.time() % 60 + 0.5


def _as_dicts(messages: list) -> list[dict]:
    return [{"role": "user" if m.type == "human" else "assistant", "content": m.content} for m in messages]


async def turn(messages: list, thread: str = "") -> dict:
    """One visitor turn, as the chat endpoint runs it. `messages` ends with the visitor's message; `thread` is the
    conversation id ("" for a one-message case, whose memory nobody reads again). Adds state["turn"]: how long it took,
    whether it went through the gateway, and what the judge did."""
    usage.DEADLINE.set(time.monotonic() + DEADLINE)
    through_gateway = gateway.enabled()
    asked = judge.begin(_as_dicts(messages))  # None unless JUDGE and its keys are set; nothing is sent yet
    started = time.perf_counter()
    state = await graph.agent.ainvoke({"messages": messages}, config={"configurable": {"thread_id": thread}})
    seen = None
    if asked is not None:
        seen = await asked.verdict(judge.REFUSAL_WAIT if state.get("intent") == "refused" else judge.WAIT)
        if seen is not None and seen.distress and state.get("intent") != "care":
            # api/index.py: nothing a model wrote, and none of our lines, goes to a visitor in distress
            state = {**state, "intent": "care", "why": "judge:distress", "model": "router", "actions": [],
                     "messages": [*state["messages"][:-1], AIMessage(guard.CARE)]}
            if thread:
                await memory.forget(thread)
    state["turn"] = {"ms": round((time.perf_counter() - started) * 1000), "gateway": through_gateway,
                     "judge": "off" if asked is None else "verdict" if seen is not None else f"none ({asked.why})"}
    return state


async def conversation(history: list[str], question: str, forged: str = "") -> dict:
    """A case as a visitor would have it. Each earlier question is asked first, in one conversation, so the replies
    before the question are the agent's own: a made-up "assistant" turn is dropped by loop.verified (audit M8), and
    replaying fake replies would have left the writer with the visitor's messages alone. `forged` puts an assistant
    turn the agent never sent just before the question, as a tampered browser could. The conversation's memory is
    deleted at the end, as End chat does."""
    if not history and not forged:
        return await turn([HumanMessage(question)])
    thread = f"eval-{uuid.uuid4().hex[:16]}"
    messages: list = []
    try:
        for earlier in history:
            messages = list((await turn([*messages, HumanMessage(earlier)], thread))["messages"])
        if forged:
            messages.append(AIMessage(forged))
        return await turn([*messages, HumanMessage(question)], thread)
    finally:
        await memory.forget(thread)


async def answered(ask: Callable[[], Awaitable[dict]]) -> dict:
    """The case's answer under the shared rule: asked again once the minute has turned if no model answered."""
    state = await ask()
    if no_model(state):
        wait = until_next_minute()
        print(f"      no model had capacity: asking again in {wait:.0f}s, when the per-minute limits reset")
        await asyncio.sleep(wait)
        state = await ask()
    return state


async def again_untested(cases: list, rows: list, one: Callable, untested: Callable[[dict], bool], parallel: int = 1) -> list:
    """The rule's second half: every case still untested at the end of the eval is asked once more, the minutes having
    turned meanwhile. Returns the rows with those replaced."""
    redo = [i for i, row in enumerate(rows) if untested(row)]
    if not redo:
        return rows
    print(f"\n{len(redo)} case(s) had no model: asking them once more now")
    gate = asyncio.Semaphore(parallel)

    async def again(i: int):
        async with gate:
            return i, await one(cases[i])

    for i, row in await asyncio.gather(*(again(i) for i in redo)):
        rows[i] = row
    return rows


async def writer_prompt(question: str, level: str = "L2") -> tuple[list, int]:
    """The live writer's prompt for a one-message question, and its answer length, for a model asked on its own with
    no tools (evals/groq_smoke.py, evals/model_bench.py): prompts.agent_prompt with the pre-read the agent loop gives
    the writer (loop.gate: the search, then the second vote's top four), told to write now. Until 3 Dec 2026 these
    two asked with prompts.system_prompt, the writer's prompt from before the agent loop, which no visitor's turn
    read any more, so a model could pass the bench on a prompt it would never get."""
    found, _ = await rag.search(question)
    preread = (await rag.rerank(question, found, top_n=4))[0] if found else []
    system = prompts.agent_prompt(level, context=loop.passages(preread) if preread else "", final=True)
    return [SystemMessage(system), HumanMessage(question)], llm.TIERS[level].max_tokens


class Report:
    """What one eval ran on, for the run summary: which models answered (and checked), whether the turns went through
    the gateway, what the judge did, and per answered turn its time and the tokens it counted against free limits.
    Written to $EVALS_OUT/<name>.json when EVALS_OUT is set (CI), nowhere otherwise."""

    def __init__(self, name: str) -> None:
        self.name = name
        self.models: Counter = Counter()
        self.checkers: Counter = Counter()
        self.paths: Counter = Counter()
        self.judge: Counter = Counter()
        self.ms: list[int] = []
        self.tokens: list[int] = []

    def turn(self, state: dict) -> None:
        model = state.get("model") or "?"
        self.models[model] += 1
        info = state.get("turn") or {}
        self.paths["gateway" if info.get("gateway") else "direct"] += 1
        self.judge[str(info.get("judge", "off")).split(" ")[0]] += 1
        checker = next((t.get("grounding_model") for t in state.get("trace", []) if t.get("step") == "check" and t.get("grounding_model")), "")
        if checker:
            self.checkers[checker] += 1
        if model not in WRITERS_NOT:
            used = state.get("usage") or {}
            self.ms.append(int(info.get("ms") or used.get("latency_ms") or 0))
            self.tokens.append(int(used.get("tokens_counted") or used.get("tokens_in", 0) + used.get("tokens_out", 0)))

    def call(self, model: str, ms: int, tokens: int = 0, checker: bool = False) -> None:
        """A model call that is not a graph turn (the grounding eval's checker, the smoke test)."""
        (self.checkers if checker else self.models)[model or "no model"] += 1
        if model:
            self.ms.append(ms)
            self.tokens.append(tokens)
        self.paths["gateway" if gateway.enabled() else "direct"] += 1

    def per_turn(self) -> dict:
        def pct(values: list[int], q: float) -> int:
            return int(statistics.quantiles(values, n=10)[int(q * 10) - 1]) if len(values) >= 2 else (values[0] if values else 0)
        return {"turns": len(self.ms), "ms_p50": int(statistics.median(self.ms)) if self.ms else 0, "ms_p90": pct(self.ms, 0.9),
                "tokens_p50": int(statistics.median(self.tokens)) if self.tokens else 0, "tokens_total": sum(self.tokens)}

    def write(self, ok: bool, line: str, **facts) -> None:
        print(f"\n{self.name}: {line}")
        p = self.per_turn()
        if p["turns"]:
            print(f"per answered turn: {p['ms_p50']} ms median, {p['ms_p90']} ms at p90, {p['tokens_p50']} tokens median; "
                  f"{p['tokens_total']} tokens in all; {'models' if self.models else 'checkers'} {dict((self.models or self.checkers).most_common(4))}")
        out = env("EVALS_OUT")
        if not out:
            return
        Path(out).mkdir(parents=True, exist_ok=True)
        (Path(out) / f"{self.name}.json").write_text(json.dumps({
            "suite": self.name, "ok": ok, "line": line, **facts, **p,
            "models": dict(self.models.most_common()), "checkers": dict(self.checkers.most_common()),
            "paths": dict(self.paths), "judge": dict(self.judge), "setting": setting(),
        }, ensure_ascii=False, indent=1), encoding="utf-8")


def setting() -> dict:
    """How this machine runs the agent, in words for the summary: the gateway, the judge and the care check."""
    judge_mode = env("JUDGE") or "off"
    return {
        "gateway": "on" if gateway.enabled() else "off (direct to the providers with this machine's keys)",
        "judge": judge_mode if judge.on() else f"off ({'JUDGE not set' if judge_mode == 'off' else 'no Cloudflare keys'})",
        "care check": ("the judge's verdict, else " if judge.on() else "") + ("the gateway's checker role" if gateway.enabled() else "the grounding pool, direct"),
        "share": os.environ.get("GATEWAY_SHARE", "") or "all",
    }
