"""The agent's HTTP API (FastAPI), deployed as a Vercel Python Function.

Browsers never call this directly: the Next.js gateway (app/api/chat/route.ts) runs the security checks
(bot check, rate limits, daily budget) and then calls these endpoints with a shared secret.

Run locally:  npm run agent   →  http://127.0.0.1:8000
"""

import asyncio
import hmac
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Annotated, Literal

IMPORTS_BEGAN = time.perf_counter()  # the boot log says how long the imports below took (most of a cold start)
sys.path.insert(0, str(Path(__file__).parent.parent))  # makes the `agent` package importable on Vercel

import sentry_sdk
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage
from pydantic import BaseModel, Field, model_validator

from agent import judge, memory as session_memory, usage
from agent.config import env
from agent.graph import RECENT_CHAT, WARM_EVERY, agent, warm_prefix_cache
from agent.guard import CARE, BriefReader, StreamGuard, may_be_care
from agent.pages import shown_page
from agent.summarize import summarize

# Sentry's own integrations for model libraries report errors the agent has already handled (a failed model call, a
# tool call whose arguments didn't fit), each under one of these names.
AI_ERRORS = {"langchain", "langgraph", "openai", "google_genai", "anthropic", "huggingface_hub"}


def sentry_safe(event: dict, _hint: dict | None = None) -> dict:
    """Runs on every error and every traced request before it leaves for Sentry.

    A request is reported as its method and its address: the headers carry the gateway's shared secret and the
    warm-up key, and Sentry's own list of sensitive headers has neither.

    An error from a model library is reported as its type and where it happened, without its message: that message
    is the provider's or the validator's own text, and it can quote what a model wrote from the question."""
    request = event.get("request")
    if isinstance(request, dict):
        event["request"] = {part: request[part] for part in ("method", "url") if part in request}
    errors = (event.get("exception") or {}).get("values") or []
    if any((error.get("mechanism") or {}).get("type") in AI_ERRORS for error in errors):
        for error in errors:  # the chained ones too: the cause is where the quoted text usually sits
            error["value"] = ""
    return event


if env("NEXT_PUBLIC_SENTRY_DSN") and env("VERCEL"):  # deployed only: local runs and evals stay out of Sentry
    # Errors from the Python agent go to the same Sentry project: what failed and where, not what was said.
    sentry_sdk.init(
        dsn=env("NEXT_PUBLIC_SENTRY_DSN"),
        environment=env("VERCEL_ENV", "development"),
        traces_sample_rate=0.1,
        send_default_pii=False,
        max_request_body_size="never",
        # A stack frame's variables are the visitor's messages, the prompt and the secret headers (x_agent_secret,
        # x_warm_key): Sentry would send them with every error, and scrubs a variable only by its exact name.
        include_local_variables=False,
        before_send=sentry_safe,
        before_send_transaction=sentry_safe,
    )

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
BOOTED = time.time()  # when this server instance started (the warm-up log shows how fresh it was)
IMPORTS_MS = round((time.perf_counter() - IMPORTS_BEGAN) * 1000)


def process_age_ms() -> int | None:
    """How long ago this Python process started (Linux only): what the runtime spent before this file ran."""
    try:
        started_ticks = int(Path("/proc/self/stat").read_text().rsplit(")", 1)[1].split()[19])
        uptime = float(Path("/proc/uptime").read_text().split()[0])
        return round((uptime - started_ticks / os.sysconf("SC_CLK_TCK")) * 1000)
    except Exception:
        return None


BEFORE_IMPORTS_MS = None if (age := process_age_ms()) is None else age - IMPORTS_MS  # interpreter and runtime start


class Message(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=4000)
    starter: bool = False  # a starter quick answer the browser showed itself


MAX_CHAT_CHARS = 20_000  # everything one turn sends


class ChatRequest(BaseModel):
    """One turn, in the gateway's own bounds (lib/chat-types.ts LIMITS, lib/server/validate.ts)."""

    conversation_id: str = ""
    session_id: str = Field("", max_length=64)  # the visit, so token totals add up per visit
    # What the visitor wrote before `messages`, oldest first. A gateway or a tab from before this field sends none.
    earlier: list[Annotated[str, Field(max_length=2500)]] = Field([], max_length=24)
    messages: list[Message] = Field(min_length=1, max_length=12)

    @model_validator(mode="after")
    def within_bounds(self) -> "ChatRequest":
        if sum(map(len, self.earlier)) + sum(len(m.content) for m in self.messages) > MAX_CHAT_CHARS:
            raise ValueError("history too long")
        return self

    def conversation(self) -> list[Message]:
        """The whole of it, oldest first. The earlier messages are the browser's word like the rest: they get the same
        checks (loop.verified)."""
        return [*(Message(role="user", content=text) for text in self.earlier), *self.messages]


class SummaryRequest(BaseModel):
    messages: list[Message] = Field(max_length=40)
    shared_details: bool = False  # the visitor filled in the contact form: that it happened, never what they typed
    session_id: str = Field("", max_length=64)
    conversation_id: str = Field("", max_length=64)  # the chat is over: its working memory is deleted


class ForgetRequest(BaseModel):
    conversation_id: str = Field(min_length=1, max_length=64)


def check_secret(secret: str | None) -> None:
    expected = env("AGENT_SHARED_SECRET")
    if env("VERCEL") and not expected:
        raise HTTPException(503, "AGENT_SHARED_SECRET is not configured")
    if expected and not hmac.compare_digest(secret or "", expected):
        raise HTTPException(401, "unauthorized")


def loaded() -> bool:
    """Whether this instance already holds what a first answer loads: the chunks, the scope and answer banks and, when
    built in, the chunks' vectors and the local embedding model. Each sits in an lru_cache once loaded."""
    from agent import cache, embeddings, rag, scope

    parts = [rag.load, scope.bank, cache.bank] + ([rag.index, embeddings._session] if embeddings.ENGINES[0].ready else [])
    return all(part.cache_info().currsize for part in parts)


def load() -> None:
    from agent import cache, embeddings, rag, scope

    rag.load()
    scope.bank()
    cache.bank()
    if embeddings.ENGINES[0].ready:
        rag.index()


def stale_data() -> list[str]:
    """The agent's built data that no longer matches what this instance serves: the search index (built from other
    content), the answer bank (built for other content, another writer prompt or tools, so cache.bank() is off and every
    first question costs model calls). Both follow a push only when CI's rebuild commit lands (audit M13)."""
    from agent import cache

    return [part for part, old in (("search index", cache.index_stale()), ("answer bank", cache.bank_stale())) if old]


def missing_engine() -> bool:
    """On Vercel the local embedding model ships with the function: without it every question costs a Cloudflare call,
    and when that fails, search is by keywords alone. On a developer's machine it may simply not be there."""
    from agent import embeddings

    return bool(env("VERCEL")) and not embeddings.ENGINES[0].ready


def preload() -> None:
    """Loads what a first answer needs as this instance starts, whatever request started it. Vercel runs several
    instances: one started by a summary or a session lookup used to stay half-loaded, and the visitor whose question
    landed there waited for the load. Best-effort: a chat still loads anything missing itself."""
    from agent import embeddings

    started = time.perf_counter()
    if stale := stale_data():
        print(json.dumps({"event": "data_stale", "stale": stale, "note": "CI's rebuild commit hasn't landed"}))
        sentry_sdk.capture_message(f"Agent data is stale ({', '.join(stale)}): CI's rebuild commit hasn't landed", level="warning")
    try:
        load()
        if embeddings.ENGINES[0].ready:
            embeddings._local(("warm",))  # loads the ONNX model and runs it once
        if missing_engine():
            raise RuntimeError("the local embedding model is not in this build")
    except Exception as err:  # reported once an instance, here: the warm-up below is called every 4 minutes
        print(f"[boot] preload failed: {type(err).__name__}")
        sentry_sdk.capture_exception(err)
    # A cold start, in its parts: the runtime before this file ran, this file's imports, and the loading just done.
    print(json.dumps({"event": "boot", "ms": round((time.perf_counter() - started) * 1000), "imports_ms": IMPORTS_MS,
                      "before_imports_ms": BEFORE_IMPORTS_MS}))


preload()


@app.get("/api/agent/warm")
async def warm(src: str = "", x_warm_key: str | None = Header(None)):
    """Public. Wakes the agent before a visitor asks: an instance that starts loads everything (preload), so this only
    has to start one. Already warm: returns at once. The CDN keeps the reply for 3 minutes, so visitors in that window
    don't reach the function at all; the Cloudflare cron that keeps the agent awake (cloudflare/warm/) asks with a
    fresh URL each time, src=cron — and only that caller also keeps Groq's prompt cache warm (graph.warm_prefix_cache:
    tiny cached calls, at most once every 100 minutes however often this is hit). A visitor's warm-up never calls an
    LLM."""
    from agent import embeddings

    started = time.perf_counter()
    # Only the cron, proving itself with WARM_KEY (the same secret in the Worker), counts as the cron: anyone else
    # inventing src=cron URLs just gets a visitor's warm-up, which never calls a model.
    expected = env("WARM_KEY")
    if src == "cron" and not (expected and hmac.compare_digest(x_warm_key or "", expected)):
        src = "site"
    was_cold = not loaded()
    broken = missing_engine()
    if was_cold:
        try:
            await asyncio.to_thread(load)
            if (local := embeddings.ENGINES[0]).ready:
                await local.embed(["warm"])  # loads the ONNX model and runs it once
        except Exception as err:
            print(f"[warm] failed: {type(err).__name__}")
            broken = True
    if broken:  # said as what it is, and never kept by the CDN: the cron's run then shows as failed
        return JSONResponse({"ok": False}, status_code=503, headers={"Cache-Control": "no-store"})
    await judge.warm()  # opens the judge's connection ahead of the first question; asks the model nothing
    prefix_cache: list[str] = []
    if src == "cron":
        try:
            prefix_cache = await warm_prefix_cache()
        except Exception as err:
            print(f"[warm] prefix cache failed: {type(err).__name__}")
    ms = round((time.perf_counter() - started) * 1000)
    print(json.dumps({"event": "warm", "src": src[:16] or "site", "was_cold": was_cold, "ms": ms,
                      "instance_age_s": round(time.time() - BOOTED), **({"prefix_cache": prefix_cache} if prefix_cache else {})}))
    return JSONResponse({"ok": True, "was_cold": was_cold, "ms": ms}, headers={"Cache-Control": "public, max-age=0, s-maxage=180"})


@app.post("/api/agent/chat")
async def chat(req: ChatRequest, x_agent_secret: str | None = Header(None), x_caller: str | None = Header(None)):
    """Streams the answer as NDJSON events, one JSON object per line:
        {"type": "text", "text": "…"}        more of the answer
        {"type": "replace", "text": "…"}     the output guard changed what was shown: show this instead
        {"type": "navigate", "path": "/…", "label": "…"}   take the visitor to this page
        {"type": "ui", "move": "back"}                     do it where the visitor is (pages.MOVES): back, next, scroll…
        {"type": "links", "links": [{"path", "label"}], "auto": false}  "take me there" buttons under the answer
        {"type": "usage", "tokens": 123}                   tokens this turn counted against free limits (chat shows a total)
        {"type": "meta", "model": …, "level": …, …}        for the admin dashboard; the gateway strips it
    Every sentence passes the output guard (Gate 4) before it leaves the server. A model's words stream only once its
    reply has begun (its BRIEF line has passed); a decline, the care signal or a tool round's aside never streams, and
    the turn's final reply is sent whole instead. When every model is busy, the agent answers with the short version
    from the site (loop.fallback), so there is always a reply."""
    check_secret(x_agent_secret)
    usage.CALLER.set((x_caller or "")[:64])  # the visitor's network (hashed): fair shares and failure counting
    usage.DEADLINE.set(time.monotonic() + 45)  # the function is stopped at 60 s; leave time to finish the stream
    sent = req.conversation()
    turn = judge.begin([m.model_dump() for m in sent])  # None unless JUDGE=shadow; nothing is sent yet
    # Starter quick answers (shown by the browser, not written by the agent) are marked, so a question typed after
    # them still counts as the start of the conversation (loop._fresh).
    history = [(HumanMessage if m.role == "user" else AIMessage)(m.content, additional_kwargs={"starter": True} if m.starter else {})
               for m in sent]
    started = time.perf_counter()
    result: dict = {"trace": [], "cold": not loaded()}  # cold: this turn met an instance that hadn't loaded yet
    line = lambda event: json.dumps(event, ensure_ascii=False) + "\n"  # noqa: E731

    async def events():
        output = StreamGuard()
        brief = BriefReader()  # the agent's hidden first line: the page it chose, sent before the reply
        moved = ""  # the page the visitor has been taken to already
        replaced = False  # a "replace" went out: the browser started the reply over
        call = None  # the LLM call being streamed
        live = True  # False once a call broke off mid-answer: the next model's answer is then sent whole, at the end
        final = None  # the answer as the graph finished it (after the output guard)
        care: bool | None = None  # the judge's answer to "is this visitor in distress?", once it has been asked
        opening = ""  # the reply's first words: the page is not moved while they could still be the care signal

        async def distress(wait: float = judge.WAIT) -> bool:
            """Asked just before anything is shown. The judge was asked when the turn left the gates, and a model's
            first words take longer than its verdict, so this seldom waits. Until a verdict is in, the answer is no."""
            nonlocal care
            if care is None and turn:
                verdict = await turn.verdict(wait)
                if verdict is not None:
                    care = verdict.distress
            return bool(care)

        # The conversation id is the agent's thread: its memory (agent/memory.py) follows it across turns and servers.
        run = agent.astream({"messages": history}, stream_mode=["messages", "updates"],
                            config={"configurable": {"thread_id": req.conversation_id}})
        async for mode, data in run:
            if mode == "messages":  # LLM tokens, as they are generated
                chunk, meta = data
                if meta.get("langgraph_node") == "respond" and isinstance(chunk, AIMessageChunk) and chunk.text:
                    if chunk.id != call:  # another call: a tool round's next round, a second opinion, or a replacement model
                        call = chunk.id
                        brief, opening = BriefReader(), ""
                        if output.sent:
                            live = False  # the earlier model broke off mid-answer: "replace" sends the new one whole
                        else:
                            output = StreamGuard()
                    body = brief.push(chunk.text)
                    if (body or brief.show) and await distress():
                        break  # nothing a model wrote is shown to a visitor in distress
                    opening += body
                    if (brief.show and not moved and not output.sent and not may_be_care(opening)  # never before a care reply
                            and not any(a["type"] == "navigate" for a in result.get("actions", []))):
                        if shown := shown_page(brief.show):
                            moved = shown["path"]
                            yield line(shown)
                    if live and body:
                        for kind, text in output.push(body):
                            replaced |= kind == "replace"
                            yield line({"type": kind, "text": text})
            else:  # "updates": what each node returned
                for update in data.values():
                    update = update or {}
                    result["trace"] += update.get("trace", [])
                    result.update({k: update[k] for k in ("intent", "why", "level", "model", "usage", "actions", "economy", "rescued") if k in update})
                    if update.get("messages"):
                        final = update["messages"][-1].content
        if care:
            await run.aclose()  # stops the writer: its answer will not be used
        elif await distress(judge.REFUSAL_WAIT if result.get("intent") == "refused" else judge.WAIT):
            pass  # a refusal, or an answer that arrived whole and not as a stream, was about to go to someone in distress
        if care:  # the reply is ours, word for word: no page, no links, nothing a model wrote
            result.update({"intent": "care", "why": "judge:distress", "model": "router", "actions": []})
            final = CARE
            if req.conversation_id:  # the graph may have finished, and remembered the turn, before the verdict came in
                await session_memory.forget(req.conversation_id)
        if result.get("intent") == "care":  # the judge's verdict or the writer's own signal (graph.check)
            live = False  # whatever the stream guard holds is not for the visitor
        if result.get("why") == "judge:not_on_site":
            live = False  # the guard holds the writers' refusal, which our own line has replaced (loop.respond)
        # One structured log line per turn (visible in Vercel logs). No message text is logged.
        print(json.dumps({"event": "agent_turn", "conversation": req.conversation_id, "ms": round((time.perf_counter() - started) * 1000), **result}, default=str))
        for kind, text in output.finish() if live else []:
            replaced |= kind == "replace"
            yield line({"type": kind, "text": text})
        if final is not None and final != output.sent:  # canned replies, or the graph's guard changed the answer
            replaced |= bool(output.sent)
            yield line({"type": "replace" if output.sent else "text", "text": final})
        for action in result.get("actions", []):
            # Sent mid-stream already? Then not again, unless the answer was replaced since: the browser starts the
            # reply over at a "replace" and forgets the page it opened for it, and the first link under the new answer
            # would move the visitor a second time, to a page the agent did not choose. Being taken to the page they are
            # on moves nobody. The booking card is never sent twice: the visitor may be filling it in.
            if action["type"] in ("navigate", "book") and action["path"] == moved and not (replaced and action["type"] == "navigate"):
                continue
            yield line(action)
        # This turn's tokens as the free limits count them (Groq's cached prompt tokens are free), 0 when no model was
        # needed; the chat shows the running total.
        used = result.get("usage") or {}
        yield line({"type": "usage", "tokens": used.get("tokens_counted", used.get("tokens_in", 0) + used.get("tokens_out", 0))})
        # For the admin dashboard only: the gateway records this line and strips it, so visitors never see models.
        yield line({"type": "meta", "intent": result.get("intent", ""), "why": result.get("why", ""), "level": result.get("level", ""),
                    "model": result.get("model", ""), "tokens_in": used.get("tokens_in", 0), "tokens_out": used.get("tokens_out", 0),
                    "ms": round((time.perf_counter() - started) * 1000)})

        counts = dict(result.get("usage") or {})  # real token counts from the provider
        if result.get("intent") == "refused":
            counts["refused"] = 1  # questions the refusal pipeline turned down
        if counts:  # added to this visit's totals
            await usage.add_to_session(req.session_id, counts, model=result.get("model", "") if result.get("usage") else "")
        if result.get("usage"):  # a model answered: worth keeping Groq's prefix cache warm for the next question
            await usage.mark(RECENT_CHAT, WARM_EVERY)
        if judged := await judge.record(turn, result):  # counts only: the verdict beside what the gates did
            print(json.dumps({"event": "judge", "conversation": req.conversation_id, "gates": judge.gates_said(result), **judged}))

    stream = events()
    first = await anext(stream)  # the turn runs up to its first event here: a failure before it is an HTTP error, not a cut stream

    async def body():
        yield first
        async for event in stream:
            yield event

    return StreamingResponse(body(), media_type="application/x-ndjson; charset=utf-8", headers={"Cache-Control": "no-store"})


@app.post("/api/agent/summarize")
async def summarize_chat(req: SummaryRequest, x_agent_secret: str | None = Header(None), x_caller: str | None = Header(None)):
    check_secret(x_agent_secret)
    usage.CALLER.set((x_caller or "")[:64])
    usage.DEADLINE.set(time.monotonic() + 25)  # the gateway waits 30 s for a summary
    if req.conversation_id:
        await session_memory.forget(req.conversation_id)
    return await summarize([m.model_dump() for m in req.messages], req.session_id, req.shared_details)


@app.post("/api/agent/forget")
async def forget_chat(req: ForgetRequest, x_agent_secret: str | None = Header(None)):
    """The chat is over and no model is summarising it (the summary budget is spent, or a lead already logged it):
    its working memory goes all the same. Secret required."""
    check_secret(x_agent_secret)
    await session_memory.forget(req.conversation_id)
    return {"ok": True}


@app.get("/api/agent/session/{session_id}")
async def session_usage(session_id: str, x_agent_secret: str | None = Header(None)):
    """A visit's token totals, as columns for the Sessions sheet. Secret required."""
    check_secret(x_agent_secret)
    if not re.fullmatch(r"[0-9a-f-]{36}", session_id):
        raise HTTPException(400, "bad session id")
    totals, per_model = await usage.session(session_id)
    turns = sum(totals.get(f"level_{lv}", 0) for lv in ("L1", "L2", "L3"))  # answers written; one can take several calls
    calls, tokens_in, tokens_out = totals.get("calls", 0), totals.get("tokens_in", 0), totals.get("tokens_out", 0)
    models = ", ".join(f"{name.split('/')[-1]} ×{n}" for name, n in sorted(per_model.items(), key=lambda kv: -kv[1]))
    levels = " · ".join(f"{lv} ×{totals[f'level_{lv}']}" for lv in ("L1", "L2", "L3") if totals.get(f"level_{lv}"))
    return {
        "tokensIn": tokens_in,
        "tokensOut": tokens_out,
        "tokensTotal": tokens_in + tokens_out,
        "llmCalls": calls,
        "models": f"{models} ({levels})" if levels else models,  # e.g. "gpt-oss-120b ×2, gpt-oss-20b ×1 (L1 ×1 · L2 ×2)"
        "switches": totals.get("switches", 0),
        "avgLatency": round(totals.get("latency_ms", 0) / turns) if turns else 0,
        "summaryTokens": totals.get("summary_tokens", 0),
        "refused": totals.get("refused", 0),  # questions the refusal pipeline turned down
    }


@app.get("/api/agent/health")
async def health(x_agent_secret: str | None = Header(None)):
    """Public: just "ok". With the secret: the model web — each level's pool and every model's budget today."""
    expected = env("AGENT_SHARED_SECRET")
    if not (expected and hmac.compare_digest(x_agent_secret or "", expected)):
        return {"ok": True}
    if _health["at"] > time.time() - HEALTH_CACHE_S:  # the dashboard polls every 2 min: a few Redis reads once a minute at most
        return _health["report"]
    from agent import embeddings, llm

    # One read for every model and embedding route: this report was 28 Redis commands until 30 Dec 2026.
    used = await usage.get_all([m.name for m in llm.M.values()] + [e.remote.name for e in embeddings.ENGINES if e.remote])
    models = {}
    for key, m in llm.M.items():
        u = used[m.name]
        models[key] = {"model": m.name, "available": m.available, "paused": bool(u["paused"]),
                       "requests_today": f"{u['req_day']}/{m.rpd or '∞'}",
                       "tokens_today": f"{u['tok_day']}/{m.tpd or '∞'}", "tokens_this_minute": u["tok_min"]}
    engines = {}  # the embedding lineup, in order; the local one is test-run so a broken runtime shows here
    for e in embeddings.ENGINES:
        engines[e.name] = {"model": e.model, "ready": e.ready,
                           "paused": bool(used[e.remote.name]["paused"]) if e.remote else False}
        if e.remote is None and e.ready:
            try:
                engines[e.name]["probe"] = f"ok, {(await e.embed(['ping'])).shape[1]}-dim"
            except Exception as err:
                engines[e.name]["probe"] = f"failed: {type(err).__name__}"
    from agent import cache

    meta = cache.DATA_DIR / "answers.json"
    info = json.loads(meta.read_text(encoding="utf-8")) if meta.exists() else {}
    bank = {"status": "on" if cache.bank() is not None else "off", "stale": cache.bank_stale(), "built_for": info.get("version"), "site_content": cache.VERSION,
            "model": info.get("model"), "intents": len(info.get("intents", [])),
            "answers": sum(bool(i.get("text")) for i in info.get("intents", [])), "disabled_by_env": env("ANSWER_BANK") == "off"}
    if (loaded := cache.bank()) is not None:  # probe: embed the first answered intent's own question; it must come back as a hit
        try:
            asked = next(i["q"] for i in loaded[2] if i.get("text"))
            engine, vectors = await embeddings.embed([asked])
            hit = cache.from_bank(asked, None if vectors is None else vectors[0])
            bank["probe"] = f"hit, score {hit['score']}" if hit else "miss"
            bank["probe_engine"] = engine.name if engine else "none"
        except Exception as err:
            bank["probe"] = f"failed: {type(err).__name__}"
    report = {"ok": True, "index_stale": cache.index_stale(), "levels": {lv: t.pool for lv, t in llm.TIERS.items()},
              "summaries": llm.SUMMARY_POOL, "shared_pools_today": await usage.pools(), "embeddings": engines,
              "answer_bank": bank, "models": models}
    _health.update(at=time.time(), report=report)
    return report


HEALTH_CACHE_S = 60
_health: dict = {"at": 0.0, "report": None}  # this instance's last full health report
