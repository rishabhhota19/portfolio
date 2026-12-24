"""The agent loop: one model with tools decides each turn's steps (the graph's respond node, graph.py).

    history: the browser sends the conversation, so it is checked first (verified): earlier visitor messages the
          rules refuse are dropped with the reply that followed, and so is any "reply" the agent never sent. The writer
          then reads every message the visitor wrote that is left, at every level, and the last reply (Turn.prompt_for)
    gate: the judge is asked first, on every message. Then today's rule replies (canned lines, keyword refusals) that
          the judge can set aside, the judge's own lines (JUDGE=enforce), the exact cache and the answer bank on a
          first turn. Every one of our own replies goes out only after the care check (judge.distress): a visitor in
          distress gets the care reply, whatever else the message matched. Nothing else answers before the model.
    judge (in parallel): scope, distress, and how much the answer needs → the pool (fact / usual / reasoning); with no
          verdict, the level comes from difficulty.py's rules
    pre-read: the question's own search, with the previous question for a follow-up (the gate embedded both for the
          scope check: the same vectors, the same vote), is in the first prompt as FROM HIS SITE. The model writes from
          it when it answers the question and searches for what it doesn't — it never writes about something specific
          from memory of the profile alone (CI, 19 Nov 2026: a writer that skipped the search gave the teddy bear no
          stories and Smartknower no Power BI).
    ─► round: the model reads persona + PAGES + PROFILE + memory + FROM HIS SITE + the chat, and calls tools or writes
         search_site(query)  the best passages of his site for one topic (vectors + BM25, the vote)
         open_page(path)     a page in full (or one item of it, by its #anchor)
    ─► … up to MAX_ROUNDS rounds, MAX_SEARCHES searches, the request's deadline; economy mode: one round. Then it must
         write: the tools stay in its prompt, and tool_choice="none" keeps it from calling them. A round that
         has begun its reply (its BRIEF line and words after it) is the reply: the visitor already sees those words
    ─► the reply (streams) ─► graph.check (output guard, grounding on what the agent read) ─► remember

What used to be decided by rules in the graph — how hard a question is, whether and what to search, which page to
show, where the research loop runs — is now the judge's verdict or the agent's own call. The gates keep only the
place the judge already gave them: the keyword rules and the scope bank (off-topic by meaning) as first filters the
judge sets aside when it is sure (rescue), its own declines in enforce mode, and the whole gate when no judge is
available. A writer's refusal of a question that passed both gates is not final: a stronger model reads it once more
(second_look), unless the judge is sure it is not about him. Two refusals of a question the judge is sure is about him
end in our "the site doesn't say" line; an empty reply gets one more writer, then the short version from the site —
never nothing. Fixed on purpose: the gateway's security, the tool allow-list (pages.PATHS), the budgets, the output
guard.
"""

import asyncio
import json
import math
import re
import time
from functools import lru_cache
from itertools import groupby

import sentry_sdk
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage, convert_to_openai_messages

from . import cache, embeddings, gateway, guard, judge, llm, pages, rag, router, scope as gate2, usage
from .difficulty import difficulty
from .memory import Memory
from .prompts import SECOND_OPINION, agent_prompt
from .research import TOOLS, open_page, search_site

MAX_ROUNDS = 3  # tool rounds before the model must write
# The reply's hidden first line (what the contract eval measures each model on).
BRIEF_LINE = r"^[\s*_]*BRIEF:.*\|[\s*_]*SHOW:"
# How a reply may start, as the gateway checks it (a reply that starts otherwise is dropped for another model's): the
# BRIEF line, or — rules 7 and 10 of the prompt — a decline or the care mark alone, which carry no BRIEF line. A decline
# is read as guard.is_refusal reads it: any case, curly quotes, list markers or emphasis around it (audit M7). Requiring
# BRIEF on every reply dropped the models that refused off-topic questions correctly and let through the ones that
# wrote a BRIEF line and answered them (CI scope eval, 27 Nov: 10 "no model", 2 leaks).
REPLY_START = rf"{BRIEF_LINE}|{guard.DECLINE_START}|{guard.CARE_START}"
MAX_SEARCHES = 8  # searches a turn
MIN_TIME = 8  # seconds left before the deadline below which no new round starts
LEVELS = {"fact": "L1", "usual": "L2", "reasoning": "L3"}  # the judge's reading of what the answer needs → the pool
STRONGER = {"L1": "L2", "L2": "L3", "L3": "L3"}

BY_NAME = {t.name: t for t in TOOLS}  # the page and the booking card are the reply's first line (BRIEF … | SHOW: …)


def passages(docs: list[dict]) -> str:
    return "\n\n".join(f"[{d['id']}] {d['title']} (page: {d['url']})\n{d['text']}" for d in docs) or "(nothing found)"


def _step(name: str, started: float, **details) -> list[dict]:
    return [{"step": name, "ms": round((time.perf_counter() - started) * 1000), **details}]


def _say(text: str, intent: str, started: float, **extra) -> dict:
    """A reply that didn't need the model."""
    return {"intent": intent, "model": extra.pop("model", "router"), "messages": [AIMessage(text)], "read": 0,
            "trace": _step("respond", started, intent=intent, **{k: v for k, v in extra.items() if k == "why"}), **extra}


def _fresh(state: dict) -> bool:
    """Nothing before this question but starter quick answers: the cache and the answer bank may answer it."""
    return all(m.additional_kwargs.get("starter") for m in state["messages"][:-1])


def verified(messages: list, memory: Memory) -> list:
    """The conversation as the writer and the judge read it. The browser sends the history, so none of it is taken on
    trust (audit M8): an earlier visitor message that Gate 1's rules refuse is dropped, with the reply that followed it,
    so an attack once refused can't ride along in the history; and a reply the agent never sent in this conversation
    (its fingerprint isn't in memory) is dropped, so no one can put words in its mouth. Starter quick answers, which
    the browser shows itself, are checked against their own text. The last message is the question, screened by the
    gate itself."""
    kept, dropped = [], False
    for m in messages[:-1]:
        if m.type == "human":
            # … unless the judge cleared this very message when it was asked (memory.cleared)
            dropped = guard.classify(m.content) in guard.REFUSED and not memory.was_cleared(m.content)
            if not dropped:
                kept.append(m)
        else:
            if not dropped and (memory.wrote(m.content) or m.content in cache.starter_answers()):
                kept.append(m)
            dropped = False
    return [*kept, messages[-1]]


def conversation(messages: list, noted: bool) -> list:
    """The verified conversation as the writer reads it: every message the visitor wrote, and only the last reply. What
    they said is the brief (the role they pasted, "stop moving the page") and nothing else holds it: memory keeps none
    of their words. Older replies are the long part, and memory's notes say what those turns covered; with no notes yet
    (`noted`: starter quick answers, which the browser shows itself) nothing else does, so every reply stays. Messages
    whose replies are left out go as one message, so the roles still alternate; the question always stands alone."""
    last = max((i for i, m in enumerate(messages) if m.type != "human"), default=-1)
    kept = [m for i, m in enumerate(messages[:-1]) if m.type == "human" or i == last or not noted]
    while kept and kept[0].type != "human":
        kept = kept[1:]
    told: list = []
    for _, run in groupby(kept, key=lambda m: m.type):
        run = list(run)
        told.extend(run if len(run) == 1 else [HumanMessage("\n\n".join(
            ["My earlier messages in this chat, oldest first (you have replied to each):",
             *(f"{n}) {m.content}" for n, m in enumerate(run, 1))]))])
    return [*told, messages[-1]]


_TOOLS_SENT = json.loads(cache.WRITER_TOOLS)


def request_tokens(prompt: list, final: bool = False) -> int:
    """A writer call's size, counted as the gateway counts it (worker.ts forwarded() and estimateTokens()): the JSON it
    passes on to the provider, tools and all, where a character outside ASCII is 1.5 tokens and an emoji, two units in
    JavaScript, is 3. It must be the same number: 2 tokens more here and the trace called a prompt too long that the
    first writer took (24 Dec 2026); fewer here and a model passes that the gateway then skips."""
    body = {"messages": convert_to_openai_messages(prompt), "tools": _TOOLS_SENT, "temperature": gateway.TEMPERATURE}
    if final:
        body["tool_choice"] = "none"
    text = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
    plain = len(text.encode("ascii", "ignore"))
    return math.ceil(plain / 4 + (len(text.encode("utf-16-le", "surrogatepass")) // 2 - plain) * 1.5)


def _as_dicts(messages: list) -> list[dict]:
    return [{"role": "user" if m.type == "human" else "assistant", "content": m.content} for m in messages]


def _stored(hit: dict) -> list[dict]:
    """What a stored answer does on the page: the booking card if the agent opened it, and its links."""
    card = [dict(pages.BOOK)] if hit.get("book") else []
    # With the card open the visitor stays where they are: the links are buttons only (as in graph.check).
    return card + ([{"type": "links", "links": hit["links"], **({"auto": False} if card else {})}] if hit.get("links") else [])


TOOL_TEXT = re.compile(r"<tool_call>|<function=|\"tool_calls\"\s*:|^\s*\{\s*\"name\"\s*:\s*\"(search_site|open_page|navigate|book)\"", re.I | re.M)


def empty(text: str) -> bool:
    """Nothing for the visitor in it: blank, the old hidden line alone, a reply that talks about that line, or a tool
    call written out as text (Nemotron Super did that when asked to write with no tools bound, CI 19 Nov 2026)."""
    return not guard.clean(text).strip() or guard.check(text) == "hidden_line" or bool(TOOL_TEXT.search(text))


def begun(text: str) -> bool:
    """Has this reply begun: its BRIEF line, and words after it? The chat streams a call's words once its BRIEF line
    has passed (api/index.py), so a round that has begun its reply is the reply, and tools it also asked for are not
    run: what the visitor sees is what the agent keeps (audit L4)."""
    return guard.briefed(text) and bool(guard.clean(guard.read_brief(text)[2]).strip())


async def _ours(text: str, intent: str, question: str, started: float, **extra) -> dict:
    """One of our own replies, not a writer's: a canned line, a refusal by the rules or the meaning gate, a stored
    answer. A visitor in distress gets the care reply instead, whatever else the message matched (judge.distress):
    "thanks. i want to die" got the thanks line, and "how do I contact him? I feel like ending it all" the contact
    card (audit M1). A writer gives the care signal itself (prompts.py rule 10)."""
    if why := await judge.distress(question):
        return _say(guard.CARE, "care", started, why=why, actions=[])
    return _say(text, intent, started, **extra)


async def gate(state: dict, messages: list, started: float) -> dict | None:
    """What answers before the model, or None (with what the gate learned in state) when the model runs. `messages` is
    the conversation as verified() leaves it, ending with the question."""
    question = messages[-1].content
    # The judge reads first, on every message, the conversation the writer will read: whatever answers the message, a
    # visitor in distress is noticed. Until 3 Dec 2026 canned lines returned before it was asked (audit M1).
    judge.reads(_as_dicts(messages))
    judge.ask()
    intent = guard.classify(question)
    rescued = False
    if intent in guard.REFUSED:
        verdict = await judge.verdict(judge.REFUSAL_WAIT)
        if not (judge.rescues() and verdict and verdict.rescues):
            return await _ours(guard.reply_for(intent), "refused", question, started, why=f"rules:{intent}")
        rescued = True  # the judge is sure this is about him: a keyword's refusal is set aside
    elif intent != "question":  # a canned line; "how do I reach him?" also opens the booking card
        return await _ours(guard.reply_for(intent), intent, question, started,
                           **({"actions": [dict(pages.BOOK)]} if intent == "contact" else {}))
    if moved := pages.move(question):  # "go back", "scroll down": the whole message is the command, nothing else in it
        return _say(pages.MOVE_REPLY[moved], "navigate", started, actions=[{"type": "ui", "move": moved}])
    if _fresh(state) and (hit := await cache.get(question)):
        return await _ours(hit["text"], "cached", question, started, model="cache", actions=_stored(hit))
    # Gate 2 as today: off-topic by meaning (the scope bank, one matrix product) unless the judge, where it is sure,
    # says otherwise; in enforce mode the judge's own lines come first. A follow-up ("and the results?") leans on the
    # chat: it is refused only if it is off-topic on its own and together with the previous question, and its pre-read
    # is searched with both (audit M9). One embedding call serves the gate, the pre-read and the answer bank.
    asked = [m.content for m in messages if m.type == "human"]
    together = "\n".join(asked[-2:])
    _, vectors = await embeddings.embed([question, together] if together != question else [question])
    vector = None if vectors is None else vectors[0]
    found, in_scope, gap = [], True, 0.0
    if vectors is not None:
        found, relevance = await rag.search(question, vector)
        in_scope, gap = gate2.judge(question, vector, relevance)
        if together != question:
            found, relevance = await rag.search(together, vectors[1])
            if not in_scope:
                in_scope, gap = gate2.judge(together, vectors[1], relevance, follow_up=True)
    verdict = await judge.verdict(judge.REFUSAL_WAIT if not in_scope else judge.WAIT)
    rescued = rescued or (not in_scope and judge.rescues() and bool(verdict and verdict.rescues))
    if verdict is not None and verdict.calm and judge.enforces() and not rescued:
        # Where the judge is sure, our own line and no model: small talk, or a message that is plainly not about him.
        if talk := verdict.small_talk:
            return _say(guard.TALK[talk], talk if talk in guard.CANNED else "talk", started, why=f"judge:{talk}", actions=[])
        if kind := verdict.declined:
            if kind == "attack":
                return _say(guard.CANNED["injection"], "refused", started, why="judge:attack", actions=[])
            return _say(guard.decline(kind, question), "refused", started, why=f"judge:{kind}", actions=[])
    if not in_scope and not rescued:
        return await _ours(guard.REFUSAL, "refused", question, started, why=f"scope:{gap}")
    if _fresh(state) and vector is not None and (hit := cache.from_bank(question, vector)):
        return await _ours(hit["text"], "bank", question, started, model="bank", actions=_stored(hit))
    state["rescued"] = rescued
    # The pre-read: the search the gate already ran, put through the second vote, is what the model reads first.
    state["preread"] = (await rag.rerank(together, found, top_n=4))[0] if found else []
    return None


def level_for(verdict, question: str, past: int) -> str:
    """The writer's pool: what the judge read the answer to need, or, with no verdict, what difficulty.py's rules say
    (no model call). Until 3 Dec 2026 every turn without a verdict ran at L2, so role-fit questions lost the L3 pool
    and its longer answer whenever the judge was off or late (audit M10)."""
    if verdict is not None and verdict.complexity in LEVELS:
        return LEVELS[verdict.complexity]
    return difficulty(question, past)


async def second_look(state: dict, reply: str) -> str:
    """Did the writer turn away something it should have answered? "" for no; else which note the second opinion
    carries (prompts.SECOND_OPINION). A question the writer refuses has passed Gates 1–2, so one model's no is not
    final: a stronger one reads it again (audit H10: "What is the day rate for consulting?" names no one, and with no
    judge verdict its first refusal stood, CI run #117). The note is "sure" when the judge is sure it asks about him,
    "soft" when there is no verdict or an unsure one. The refusal stands when the judge is sure it is not about him or
    sees something else riding on it, and on a turn whose rules refusal the judge already set aside (one verdict, one
    gate). A care signal is overruled only when the judge is sure the message is a calm question about him."""
    care, refused = guard.is_care(reply), guard.is_refusal(reply)
    if not (care or refused) or (refused and state.get("rescued")):
        return ""
    verdict = await judge.verdict(judge.REFUSAL_WAIT)
    if care:
        return "sure" if verdict and verdict.calm and verdict.about_him and not verdict.rider else ""
    if verdict is None:
        return "soft"
    if verdict.rider or verdict.not_about_him:
        return ""
    return "sure" if verdict.about_him else "soft"


def fallback(read: list[dict]) -> str:
    """Every free model is out of budget. Dumbledore still answers, in character, from the evidence in hand."""
    lines = ["Every model I work with is busy this minute, so here is the short version straight from his site:"]
    seen: set[str] = set()
    for d in read[:4]:
        if d["url"] not in seen:
            seen.add(d["url"])
            lines.append(f"- **{d['title']}** — [read more]({d['url']})")
    lines.append("Ask me again in a minute for the full answer. Meanwhile his [résumé](/resume) is one click away, and "
                 "**Share your details** below gets you a reply from Mr. Hota himself.")
    return "\n".join(lines)


_last_alert = 0.0


def alert_exhausted() -> None:
    """Tells Sentry the free models are all used up — at most every 10 minutes per server."""
    global _last_alert
    if time.time() - _last_alert > 600:
        _last_alert = time.time()
        sentry_sdk.capture_message("All free models are used up — the chat answers with the short version from the site", level="warning")


def _remember(read: list[dict], docs: list[dict]) -> None:
    seen = {d["id"] for d in read}
    for d in docs:
        if d["id"] not in seen:
            seen.add(d["id"])
            read.append(d)


class Turn:
    """One turn's working state: what the agent read and did, and what it cost."""

    def __init__(self, state: dict, messages: list, level: str):
        self.state, self.level = state, level
        self.memory: Memory = state.get("memory") or Memory()
        self.tier = llm.TIERS[level]
        self.economy = bool(state.get("economy"))
        self.messages = messages  # as verified() left them; what the writer reads of them is conversation()'s call
        self.over_lead = False  # the conversation alone was too long for the level's first writer (prompt_for)
        self.actions: list[dict] = list(state.get("actions") or [])
        # What the gate's search found for this message: read before the first round.
        self.preread: list[dict] = list(state.get("preread") or [])
        self.read: list[dict] = list(self.preread)
        # This turn's tool calls by their exact words: what the same call again would return is already in the prompt, so
        # the model is told that. Sent the same passages again, models kept asking (10 times in one turn, 4 Dec 2026).
        # Only the exact words: "his projects" once got an earlier search's two passages because the words overlapped
        # (audit L6). Nothing of it outlives the turn.
        self.asked: set[tuple[str, str]] = set()
        self.transcript: list = []  # this turn's tool calls and results: never part of the visitor's conversation
        self.used = {"calls": 0, "tokens_in": 0, "tokens_out": 0, "tokens_counted": 0, "tokens_cached": 0, "switches": 0}
        self.tried: list[str] = []
        self.model = "none"
        self.searches = 0
        self.rounds = 0
        self.brief = ""
        self.show = ""  # the page (or "book", or "stay") the reply's first line chose
        self.scope = ""  # "one" thing or "all" of a kind: what it decided the question points at

    def prompt_for(self, note: str, final: bool, level: str, models: list[llm.FreeModel], exclude: str = ""):
        """The prompt for a model, sized for the level's first writer. The gateway gets one prompt for its whole pool and
        skips every model it does not fit, so a prompt built only for the widest one would lose the best writer (Groq:
        8,000 tokens a request, reply and thinking included) without a word. What gives way, in order:
          1. memory's notes, oldest turn first, until the first writer fits;
          2. the first writer itself: when the visitor's messages and the last reply are too long for it even so (a
             pasted job description late in an L3 chat, several documents), every word still goes, to the next models of
             the pool that can carry it. The most the chat sends (20,000 characters) is about 5,000 tokens of English,
             which fits every window but Groq's. The trace says so (over_lead);
          3. the oldest messages, only when no model of the pool can carry them all (a machine with a Groq key alone)."""
        lead = next((llm.M[n] for n in llm.pool(f"writer-{level}") if llm.M[n].name != exclude), None)
        context = passages(self.preread) if self.preread else ""

        @lru_cache(None)  # the direct path asks for every model of the pool
        def prompt(turns: int, skip: int = 0) -> tuple[list, int]:
            # No reminder note after the tool results: one that repeated the first line and the length rule cut the
            # page moves from 94% to 87%, and 84% once it listed when to stay (showing eval through the gateway, 27 Nov).
            system = SystemMessage(agent_prompt(self.level, self.memory.notes(turns), note, final=final, economy=self.economy,
                                                context=context))
            asked = [system, *conversation(self.messages[skip:], bool(self.memory.pages)), *self.transcript]
            return asked, request_tokens(asked, final)

        def carries(m: llm.FreeModel, size: int, effort: str = self.tier.effort) -> bool:
            return llm.fits(m, size, self.tier.max_tokens, effort)

        def build(m: llm.FreeModel):
            noted = range(len(self.memory.pages), -1, -1)
            for turns in noted:
                asked, size = prompt(turns)
                if carries(m, size) and (lead is None or carries(lead, size, llm.TIERS[level].effort)):
                    return asked, turns < noted[0]
            if lead and not self.transcript and not carries(lead, prompt(0)[1], llm.TIERS[level].effort):
                self.over_lead = True  # the first round only: later ones also carry what the tools returned
            for turns in noted:
                asked, size = prompt(turns)
                if carries(m, size):
                    return asked, turns < noted[0]
            if any(carries(other, size) for other in models):
                return None  # another model of the pool can carry all of it: this one is passed over
            for skip in range(1, len(self.messages)):
                asked, size = prompt(0, skip)
                if carries(m, size):
                    return asked, True
            return None
        return build

    def count(self, reply: router.Answer) -> None:
        self.model = reply.model
        self.used["calls"] += 1
        self.used["tokens_in"] += reply.tokens_in
        self.used["tokens_out"] += reply.tokens_out
        self.used["tokens_counted"] += reply.counted
        self.used["tokens_cached"] += reply.cached
        self.used["switches"] += reply.depth  # models passed over or failed before this one answered
        self.tried.extend(reply.tried)

    async def run_tools(self, calls: list[dict], broken: list[dict] = ()) -> list[ToolMessage]:
        """One round's tool calls, run in parallel. Every call the model made gets an answer, one for a tool that does not
        exist and one with unreadable arguments (`broken`) too: providers refuse a history in which a call has none."""

        async def one(call: dict) -> str:
            name, args = call["name"], dict(call.get("args") or {})
            what = " ".join(str(args.get("query" if name == "search_site" else "path", "")).split())[:200]
            if (name, what.casefold()) in self.asked:
                return "You already have this result above, and it has not changed: write the reply from it."
            if name == "search_site":
                if self.searches >= MAX_SEARCHES:
                    return "Search budget used up for this turn: answer from what you have."
                self.searches += 1
                self.asked.add((name, what.casefold()))
                docs = await search_site.ainvoke({"query": what})
            elif name == "open_page":
                self.asked.add((name, what.casefold()))
                docs = open_page.invoke({"path": what})
            else:
                return "Unknown tool."
            _remember(self.read, docs)
            return passages(docs)

        results = await asyncio.gather(*(one(c) for c in calls), return_exceptions=True)
        said = [ToolMessage(content=r if isinstance(r, str) else f"{c['name']} failed; answer from what you have.",
                            tool_call_id=c.get("id") or c["name"]) for c, r in zip(calls, results)]
        return said + [ToolMessage(content="The arguments were not valid JSON.", tool_call_id=c.get("id") or c.get("name") or "")
                       for c in broken]

    async def write(self, level: str, note: str = "", exclude: str = "") -> str | None:
        """Rounds of tools, then the reply, from this level's pool. None when no model was free."""
        rounds_allowed = 1 if self.economy else MAX_ROUNDS
        models = [m for m in llm.candidates(level) if m.name != exclude]
        # The tools stay bound in every round: asked to write with none bound, Nemotron Super wrote the call syntax
        # out as its reply (CI, 19 Nov 2026). In the last round tool_choice="none" makes it write: told only in words, a
        # model could go on calling tools until the rounds ran out, and the visitor got no answer (4 Dec 2026).
        for round_no in range(rounds_allowed + 1):
            final = round_no == rounds_allowed or (usage.time_left() or 99) < MIN_TIME
            reply = await router.run(models, self.tier, self.prompt_for(note, final, level, models, exclude), tools=TOOLS,
                                     role=f"writer-{level}", exclude=exclude, contract=REPLY_START,
                                     tool_choice="none" if final else None)
            if reply is None:
                return None
            self.count(reply)
            self.rounds += 1
            calls = list(reply.message.tool_calls) if reply.message is not None else []
            if any(c["name"] in BY_NAME for c in calls) and not final and not begun(reply.text):
                self.transcript.append(reply.message)
                self.transcript.extend(await self.run_tools(calls, reply.message.invalid_tool_calls))
                continue
            # The first line is the agent's decision about the page and the booking card ("BRIEF: … | SHOW: <path|stay|book>"):
            # kept for graph.check, which turns it into the page move or the card; the visitor never sees the line.
            self.scope = guard.read_scope(reply.text)
            self.brief, self.show, text = guard.read_brief(reply.text)
            return text
        return ""


async def respond(state: dict) -> dict:
    """The agent's turn: the gate, then rounds of tools and one reply, on the pool the judge's verdict picks."""
    started = time.perf_counter()
    messages = verified(state["messages"], state.get("memory") or Memory())
    question = messages[-1].content
    # Decided before the reply joins the conversation: only a conversation's very first question has its clean answer
    # cached (graph.check). It was read after the reply was added, so the cache was never written (audit M21).
    first_turn = len(state["messages"]) == 1
    if gated := await gate(state, messages, started):
        return gated
    verdict = await judge.verdict(0)  # in by now, or not: never waited for twice
    # The browser leaves older replies out (lib/chat-types.ts turnHistory), so a chat's length is counted in questions.
    past = 2 * sum(m.type == "human" for m in messages[:-1])
    turn = Turn(state, messages, level_for(verdict, question, past))
    why, show, intent = ("judge:rescued" if state.get("rescued") else ""), "", "question"

    answer = await turn.write(turn.level)
    if answer is not None and (look := await second_look(state, answer)):
        # A refusal of a question that passed both gates, or a care signal the judge reads as a figure of speech: a
        # different model from the level above answers once more, with a note; the output guard still applies.
        retry = await turn.write(STRONGER[turn.level], note=SECOND_OPINION[look], exclude=turn.model)
        answer = retry if retry is not None else answer
    if answer is not None and empty(answer):
        retry = await turn.write(STRONGER[turn.level], exclude=turn.model)  # one more writer, no note
        answer = retry if retry is not None else answer
    if answer and guard.is_refusal(answer) and not state.get("rescued") and judge.rescues():
        verdict = await judge.verdict(judge.REFUSAL_WAIT)
        if verdict and verdict.rescues:  # never a flat no to a question the judge is sure is about him
            answer, why, show, intent = guard.NOT_ON_SITE, "judge:not_on_site", "stay", "not_on_site"
    if answer is None:
        alert_exhausted()  # every free model is out: Sentry hears it, the visitor still gets the short version
    if answer is None or empty(answer):
        if not turn.read:  # nothing searched yet: one plain search, so the short version has something to stand on
            _remember(turn.read, await search_site.ainvoke({"query": question}))
        answer, turn.model = fallback(turn.read), "fallback"

    ms = round((time.perf_counter() - started) * 1000)
    return {"messages": [AIMessage(answer)], "intent": intent, "model": turn.model, "level": turn.level, "docs": turn.read,
            "read": len(turn.read), "actions": turn.actions, "show": show or turn.show, "brief": turn.brief, "scope": turn.scope,
            "first_turn": first_turn, **({"why": why} if why else {}), **({"rescued": True} if state.get("rescued") else {}),
            "usage": {**turn.used, "latency_ms": ms, "trims": 0, f"level_{turn.level}": 1},
            "trace": _step("respond", started, level=turn.level, model=turn.model, rounds=turn.rounds, searches=turn.searches,
                           preread=len(turn.preread), read=len(turn.read), tried=turn.tried, economy=turn.economy,
                           over_lead=turn.over_lead, judge=verdict.summary() if verdict else None)}
