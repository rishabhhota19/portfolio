"""Dumbledore, the agent, as a LangGraph graph. One conversation is one agent session (a thread): its memory is
loaded at the start of every turn and saved at the end, whichever model or server answers.

    START ─► recall ─► respond ─► check ─► remember ─► END
                          └── our own reply (a canned line, a refusal, a stored answer, a page move) ──► remember
                          └── the care reply ─────────────────────────────────────────────────────────────────► END

    recall    this conversation's memory (memory.py) and whether the turn runs in economy mode
    respond   the agent loop (loop.py): the history checked, the judge asked, the gates; then one model with the
              search_site and open_page tools for up to 3 rounds, and its reply (streamed)
    check     the output guard on the whole reply, the grounding check against what the agent read, the page it chose
              and the pages the reply names; the exact cache for a conversation's first clean answer
    remember  the pages the turn read and showed, its spend, its reply's fingerprint: never the visitor's words, and
              nothing at all of a turn that got the care reply

The refusal pipeline (guard.py) runs through it: Gate 1 (rules) and Gate 2 (meaning) in respond's gate, Gate 3 (the
prompt) in respond, Gate 4 (output) and Gate 5 (what gets cached) in check. Model routing is per call, not per agent:
each step draws on its own pool of free models (llm.py) through the router or the gateway, so the agent keeps its
character and its memory while the model underneath changes. When every model is out, the agent still answers in
character from the evidence in hand. It degrades; it never stops.
"""

import operator
import re
import time
from dataclasses import replace
from typing import Annotated, Any, TypedDict

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph, add_messages

from . import cache, grounding, guard, llm, loop, memory as session, pages, research, router, usage
from .prompts import agent_prompt


class State(TypedDict, total=False):
    messages: Annotated[list, add_messages]  # the conversation (the browser sends it each turn)
    intent: str  # question, refused, navigate, cached, bank, talk, not_on_site, care, or a canned one (greeting, contact, …)
    why: str  # which gate refused, or what the output guard removed
    level: str  # L1 / L2 / L3: the writer's pool (the judge's verdict, else difficulty.py)
    docs: list[dict]  # the passages the writer read this turn
    model: str  # which LLM answered (or router / cache / bank / fallback)
    usage: dict  # real tokens in/out, latency — added to the visit's totals
    actions: list[dict]  # what Dumbledore does on the page: navigate, links, the booking card
    rescued: bool  # the old rules refused this turn and the judge set that aside (JUDGE=rescue)
    brief: str  # what the agent worked out this visitor is deciding (its hidden first line, never logged)
    show: str  # the page it chose to take them to, or "stay" ("" = it didn't say)
    scope: str  # what it decided the question points at: "one" thing or "all" of a kind ("" = it didn't say)
    read: int  # how many passages the writer read this turn (check and the evals use it)
    first_turn: bool  # the question opened the conversation (decided before the reply was added): its answer may be cached
    trace: Annotated[list[dict], operator.add]  # one entry per step, for logs
    memory: Any  # this conversation's memory (memory.py)
    economy: bool  # the day's quota is thin or this chat has spent a lot: one tool round, shorter answers
    preread: list[dict]  # the gate's search for this message, read before the first round (loop.gate)


def step(name: str, started: float, **details) -> list[dict]:
    return [{"step": name, "ms": round((time.perf_counter() - started) * 1000), **details}]


def last_question(state: State) -> str:
    return next((m.content for m in reversed(state["messages"]) if m.type == "human"), "")


# ── the agent session: recall before the turn, remember after it ───────────────────────────────

ECONOMY_WATCH = ("groq-120b", "groq-qwen", "cf-120b")  # the writers whose day running out puts everyone in economy mode


async def recall(state: State, config: RunnableConfig) -> dict:
    """Loads this conversation's memory (its thread id) and decides whether the turn runs in economy mode."""
    started = time.perf_counter()
    thread = (config.get("configurable") or {}).get("thread_id") or ""
    mem = await session.load(thread) if thread else session.Memory()
    economy = mem.economy or await usage.thin([llm.M[n] for n in ECONOMY_WATCH])
    return {"memory": mem, "economy": economy, "trace": step("recall", started, turns=mem.turns, economy=economy)}


async def remember(state: State, config: RunnableConfig) -> dict:
    """Folds the turn into the conversation's memory and saves it: the next turn, on any model and any server,
    continues from here. What it keeps is the site's own words (the pages read and shown) and the reply's fingerprint,
    so the reply can be recognised when the browser sends it back (loop.verified)."""
    started = time.perf_counter()
    thread = (config.get("configurable") or {}).get("thread_id") or ""
    mem: session.Memory = state.get("memory") or session.Memory()
    if state.get("intent") == "care":  # nothing a visitor in distress wrote is kept, not even for the two hours
        return {"trace": step("remember", started, turns=mem.turns, saved=False)}
    read = list(dict.fromkeys(pages.page_of(d) for d in state.get("docs") or []))
    shown = next((a["path"] for a in state.get("actions") or [] if a["type"] in ("navigate", "book")), "")
    # A question the rules refused, the judge cleared and a writer answered: it is part of the conversation from here on.
    asked = last_question(state)
    cleared = asked if state.get("rescued") and state.get("intent") == "question" and guard.classify(asked) in guard.REFUSED else ""
    mem.remember(read, shown, (state.get("usage") or {}).get("tokens_counted", 0), state["messages"][-1].content, cleared)
    if thread:
        await session.save(thread, mem)
    return {"memory": mem, "trace": step("remember", started, turns=mem.turns, saved=bool(thread))}


# State["model"] when no model wrote the reply: "fallback" for the short version from the evidence (loop.fallback),
# "none" for no reply at all. The evals wait and ask again on either, and count it as unanswered, never as wrong.
UNANSWERED = ("none", "fallback")


# ── check (Gate 4: output, Gate 5: cache) ──────────────────────────────────

NEXT_STEP = re.compile(r"book a call|r[ée]sum[ée]|share your details|e-?mail|reach out|get in touch|linkedin|contact|talk to him|ask him", re.I)
NEXT_STEP_LINE = "\n\nNext step: **Book a call** below to talk to Mr. Hota himself, or read his [résumé](/resume)."


async def check(state: State) -> dict:
    started = time.perf_counter()
    last = state["messages"][-1]
    if last.type != "ai":  # no model answered (respond returned model "none")
        return {}
    text = last.content
    if guard.is_care(text):  # the writer saw a visitor in distress (prompts.py rule 10): the reply is ours, word for word
        return {"messages": [AIMessage(guard.CARE, id=last.id)], "intent": "care", "why": "prompt:care", "actions": [],
                "trace": step("check", started, care=True)}
    if why := guard.check(text):  # code or leaked instructions: replace the whole answer
        return {"messages": [AIMessage(guard.REFUSAL, id=last.id)], "intent": "refused", "why": f"output:{why}",
                "trace": step("check", started, blocked=why)}
    safe = guard.clean(text)  # unknown links, long numbers, IDs, other people's emails removed
    if guard.is_refusal(safe):
        return {"intent": "refused", "why": "prompt", "trace": step("check", started, refused=True)}
    # The grounding check (grounding.py): a second model reads the answer against the sources the writer had and
    # corrects what they don't support. Not for a fallback answer (built from the evidence verbatim) or our own
    # "the site doesn't say" line. The visitor already sees the streamed answer: a correction arrives as a replace.
    grounded = None
    if state.get("model") not in UNANSWERED and state.get("why") != "judge:not_on_site":
        sources = research.evidence(state, state.get("read") or 0)  # every passage the writer read this turn
        # … plus the pages the answer or the question names: the checker has to know what a named thing is. Live
        # (19 Nov 2026) "What did LCSNet achieve on osteoarthritis X-rays?" got the OA project's results under
        # LCSNet's name: the writer's chunks were the OA project's, and nothing in them said what LCSNet is.
        known = {d["id"].split("#")[0] for d in sources}
        named = [i for i in pages.named_in(f"{safe}\n{last_question(state)}") if i not in known]
        grounded = await grounding.check(last_question(state), safe, sources + research.chunks_of(named))
        safe = grounded.text
    # An answer to a role or a comparison ends with a way to act (prompts.py, the L3 shape), whichever model forgot it.
    # The turn's own reading of the question decides (the judge's, else difficulty.py): until Dec 2026 a list of words
    # did, and "What was his role at Simplilearn?" got the line too.
    if state.get("level") == "L3" and state.get("model") not in UNANSWERED and not NEXT_STEP.search(safe):
        safe += NEXT_STEP_LINE

    # The page the agent chose goes first (the visitor is taken there); pages the answer also names become buttons.
    earlier = state.get("actions", [])
    shown = pages.shown_page(state.get("show", "")) if not any(a["type"] == "navigate" for a in earlier) else None
    actions = [*earlier, shown] if shown else earlier
    links = pages.links_for(safe, research.evidence(state, 8), skip={a["path"] for a in actions})
    card = any(a["type"] == "book" for a in actions)
    stay = state.get("show") == "stay" or card  # it chose not to move them, or opened the card: the buttons stay buttons
    update: dict = {"actions": actions + [{**a, "auto": False} if stay else a for a in link_actions(links)],
                    "trace": step("check", started, links=len(links), grounding=grounded.why if grounded else "skipped:no_writer",
                                  **({"grounding_ms": grounded.ms, "grounding_model": grounded.model} if grounded and grounded.model else {}))}
    if grounded and grounded.model:  # the checker's tokens count towards the turn
        spent = dict(state.get("usage") or {})
        for key, n in (("calls", grounded.calls), ("tokens_in", grounded.tokens_in), ("tokens_out", grounded.tokens_out), ("tokens_counted", grounded.counted)):
            spent[key] = spent.get(key, 0) + n
        update["usage"] = spent
    if safe != text:
        update["messages"] = [AIMessage(safe, id=last.id)]
        update["why"] = "grounding:fixed" if grounded and grounded.fixed else "output:cleaned"
    elif state.get("first_turn") and grounded and grounded.why == "ok":
        # Gate 5: only a clean, in-scope answer a model wrote to a conversation's first question, and that a second model
        # read and passed. Never our "the site doesn't say" line, the short version of a busy minute, or an answer no
        # checker could read: those are right for that visitor at most, and this one goes to everyone who asks the same.
        # A stored answer's first link is where it takes the visitor.
        shown_page = [{"path": a["path"], "label": a["label"]} for a in actions if a["type"] == "navigate"]
        await cache.put(last_question(state), safe, links if card else [] if stay else shown_page + links, book=card)
    return update


def link_actions(links: list[dict]) -> list[dict]:
    return [{"type": "links", "links": links}] if links else []


WARM_PREFIXES = (("groq-120b", "L3"), ("groq-120b", "L2"), ("groq-20b", "L1"))  # the writers' first choices and their prefixes
WARM_EVERY = 6000  # seconds: Groq's prefix cache lives two hours unused
RECENT_CHAT = "chat:recent"  # set by every chat turn (api/index.py): the cache is only worth keeping warm while people chat


async def warm_prefix_cache() -> list[str]:
    """Keeps Groq's prompt cache warm for the writer's fixed prefix: its tools, then its persona, rules, pages, profile
    and answer shapes, exactly as loop.Turn sends them (agent_prompt with the same tools bound), so a visitor's call can
    read those ~2.5k tokens from the cache — Groq doesn't count cached tokens against its limits. Until 3 Dec 2026 this
    warmed the retired pre-loop prompt, which shared only its first ~845 tokens with the live one (audit L41).
    Measured (Nov 2026): the cache is prefix-based in 128-token blocks, takes about a minute to become visible, and
    hits are not guaranteed (per-replica), so a warm call that misses costs ~2.5k tokens. It therefore runs only while
    someone chatted in the last WARM_EVERY seconds — when the next visitor call is likely — at most once per
    WARM_EVERY across all instances. Called by the cron's warm-up (api/index.py)."""
    if not await usage.seen(RECENT_CHAT) or not await usage.claim("groq:prefix-warm", WARM_EVERY):
        return []
    warmed = []
    for name, level in WARM_PREFIXES:
        m = llm.M[name]
        if not m.available:
            continue
        tier = replace(llm.TIERS[level], chunks=0, history=0, max_tokens=8, timeout=10)
        prompt = [SystemMessage(agent_prompt(level)), HumanMessage("Reply with OK.")]
        answer = await router.run([m], tier, lambda _m, p=prompt: (p, False), tools=loop.TOOLS)
        if answer:
            warmed.append(f"{name}/{level}: {answer.cached} cached")
    return warmed


# ── wiring ──────────────────────────────────────────────────────────────────

builder = StateGraph(State)
for name, node in [("recall", recall), ("respond", loop.respond), ("check", check), ("remember", remember)]:
    builder.add_node(name, node)
builder.add_edge(START, "recall")
builder.add_edge("recall", "respond")
# A writer's reply is checked; our own reply is final as it is, and is remembered (its fingerprint) unless it is the
# care reply, of which nothing is kept.
builder.add_conditional_edges("respond", lambda s: "check" if s.get("intent") in ("question", "not_on_site")
                              else END if s.get("intent") == "care" else "remember")
builder.add_edge("check", "remember")
builder.add_edge("remember", END)
agent = builder.compile()
