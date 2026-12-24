"""The grounding check: a second model reads the finished answer against what it was written from, and corrects
what the sources do not support, before the answer is final.

    answer + SOURCES (PROFILE and the passages the writer had) ─► checker model (cheap, high-quota pool, never Groq)
      ─► {"unsupported": [claims quoted from the answer], "answer": the answer with them corrected or removed}
      ─► accepted only when each quoted claim really is in the answer, and the rewrite passes the output guard and
         keeps the answer's size ─► the corrected answer replaces the streamed one (api/index.py sends "replace")

Why: the small writers mix results between projects when two sit close in their context. "LCSNet achieved 96%
accuracy on osteoarthritis X-ray grading" was said on the live site (LCSNet: dental caries, F1 71.14% and IoU 56.8%;
the 96% is the osteoarthritis project). Retrieval now puts the right paper first, and PROFILE still names both; this
check reads the finished answer and the sources together, which the writer never does. The model decides what is
unsupported; the code only checks that the checker quoted the answer and that its rewrite is safe to show.

A checker whose reply can't be used (malformed JSON, a claim it did not quote, a rewrite that fails its own checks or
still says what it called wrong) has not checked the answer, so another one is asked, once. The check fails open: with
no model in budget, or no usable reply from either, the answer stays as written, with the reason in the turn's trace.
evals/grounding_eval.py measures it on answers with planted mistakes; --dry checks the acceptance rules alone.
"""

import asyncio
import json
import re
import time
from dataclasses import dataclass, field

from langchain_core.messages import HumanMessage, SystemMessage

from . import gateway, guard, llm, router, usage
from .config import env
from .prompts import GROUNDING_PROMPT, KNOWLEDGE

TIER = llm.Tier(chunks=0, history=0, max_tokens=700, effort="low", timeout=10, pool=llm.GROUNDING_POOL)
HEDGE_AFTER = 1.5  # seconds: the first checker gets this long alone, then the second is asked too and the first reply wins
SECOND_WITHIN = 10  # seconds a visitor may still wait for a second checker; a run with no deadline (the bank build) waits as for the first
MAX_GROWTH = 1.35  # a rewrite may not grow past this times the answer (plus a few words): a correction swaps or removes
MIN_KEPT = 0.35  # nor shrink below this share of it: a one-line stub is not a corrected answer
SMART = str.maketrans("‘’“”", "''\"\"")


@dataclass
class Grounding:
    text: str  # the answer as it stands after the check
    fixed: list[str] = field(default_factory=list)  # the claims corrected, as the checker quoted them
    why: str = "ok"  # ok | fixed | skipped:<reason> | rejected:<reason> | disputed (one named a mistake, the next found none)
    model: str = ""
    ms: int = 0
    tokens_in: int = 0
    tokens_out: int = 0
    counted: int = 0
    calls: int = 1  # 2 when the first checker's reply could not be used and another was asked


def sources(docs: list[dict]) -> str:
    """What the writer had: PROFILE, then the passages, each laid out as the writer reads them (loop.passages)."""
    passages = "\n\n".join(f"[{d['id']}] {d['title']} (page: {d['url']})\n{d['text']}" for d in docs)
    return f"PROFILE\n{KNOWLEDGE['core']}\n\nCONTEXT\n{passages}"


def parse(reply: str) -> tuple[list[str], str] | None:
    """(unsupported claims, rewritten answer) from the checker's reply, or None when it is not the JSON asked for."""
    match = re.search(r"\{.*\}", reply, re.S)
    if not match:
        return None
    try:
        # strict=False: a checker often writes the answer's line breaks as they are, not as \n. The strict parser refused
        # that, so a correction to any answer with bullets could be thrown away as "unparsed" and the mistake shown.
        data = json.loads(match.group(), strict=False)
    except json.JSONDecodeError:
        return None
    claims, answer = data.get("unsupported"), data.get("answer")
    if not isinstance(claims, list) or not isinstance(answer, str):
        return None
    return [c for c in claims if isinstance(c, str) and c.strip()], answer


LINK = re.compile(r"\[([^\]]*)\]\([^)]*\)")  # [text](/path) reads as "text"
MARKS = re.compile(r"(\*\*|__|`|(?<!\w)[*_](?=\S)|(?<=\S)[*_](?!\w))")  # bold, italics, code marks
BULLET = re.compile(r"(?m)^\s*(?:[-*•]|\d+[.)])\s+")
DASHES = str.maketrans({"–": "-", "—": "-", " ": " "})


def visible(text: str) -> str:
    """The text as a reader sees it: no Markdown marks, link text without its address, no bullets, plain dashes and
    quotes, one space, lower case. A checker quotes what it reads, which is this, not the Markdown under it."""
    text = LINK.sub(r"\1", text.translate(SMART).translate(DASHES))
    text = BULLET.sub("", MARKS.sub("", text))
    return re.sub(r"\s+", " ", text).lower().strip(" .")


def quoted(claims: list[str], answer: str) -> list[str]:
    """The claims that really are in the answer. The checker must quote what it corrects, so a claim it imagined
    cannot trigger a rewrite. Compared as a reader sees both (visible), so bold or a link inside a sentence the
    checker quoted whole no longer hides it (the lcsnet-98 case was missed this way, 22 Nov 2026)."""
    haystack = visible(answer)
    return [c for c in claims if visible(c) and visible(c) in haystack]


def accept(answer: str, rewrite: str) -> str | None:
    """Why a rewrite may not replace the answer, or None when it may."""
    if not rewrite.strip():
        return "empty"
    if guard.check(rewrite):
        return "guard"
    if guard.is_refusal(rewrite):
        return "refusal"
    if len(rewrite) > MAX_GROWTH * len(answer) + 40:
        return "grew"
    if len(rewrite) < MIN_KEPT * len(answer):
        return "stub"
    return None


def repeated(claim: str, answer: str, rewrite: str) -> bool:
    """Does the rewrite still say this claim? A value may rightly stay ("96%" moves to the project it belongs to, one
    "three" of two is corrected), so a claim said fewer times is gone, and so is one whose sentence no longer leads to it
    in the same words."""
    said, before, after = visible(claim), visible(answer), visible(rewrite)
    if after.count(said) < before.count(said):
        return False
    sentences = [s for line in answer.splitlines() for s in re.split(r"(?<=[.!?])\s+", visible(line))]
    led = [s[:s.index(said)] + said for s in sentences if said in s] or [said]  # none: the claim spans two sentences
    return all(words in after for words in led)


def decide(answer: str, reply: str) -> tuple[str, list[str], str]:
    """(the answer to show, the claims fixed, why) from the checker's reply. Pure: evals/grounding_eval.py --dry."""
    parsed = parse(reply)
    if parsed is None:
        return answer, [], "skipped:unparsed"
    claims, rewrite = parsed
    if not claims:
        return answer, [], "ok"
    real = quoted(claims, answer)
    if not real:
        return answer, [], "rejected:unquoted"
    rewrite = guard.clean(rewrite).strip()  # the same cleaning every answer gets: unknown links, long numbers
    if why := accept(answer, rewrite):
        return answer, [], f"rejected:{why}"
    if not (gone := [c for c in real if not repeated(c, answer, rewrite)]):  # it named the mistake and wrote it again
        return answer, [], "rejected:unchanged"
    return rewrite, gone, "fixed"


async def check(question: str, answer: str, docs: list[dict]) -> Grounding:
    """The answer after the check. Never raises: whatever goes wrong, the answer as written comes back, with why.
    GROUNDING=off switches the check off (the scripted judge eval, an outage drill)."""
    if env("GROUNDING") == "off":
        return Grounding(answer, why="skipped:off")
    started = time.perf_counter()
    prompt = [SystemMessage(GROUNDING_PROMPT), HumanMessage(f"{sources(docs)}\n\nQUESTION\n{question}\n\nANSWER\n{answer}")]
    fit = lambda m: (prompt, False) if llm.fits(m, llm.estimate_tokens(prompt), TIER.max_tokens) else None  # noqa: E731
    result = Grounding(answer, why="skipped:no_model")
    exclude = ""
    while True:
        left = usage.time_left()
        capped = usage.DEADLINE.set(time.monotonic() + min(left, SECOND_WITHIN)) if exclude and left is not None else None
        try:
            reply = await hedged([llm.M[n] for n in TIER.pool if llm.M[n].available and llm.M[n].name != exclude], fit, exclude)
        except Exception as err:  # the router handles model errors itself; this is for anything else
            print(f"[grounding] skipped ({type(err).__name__}: {err})")
            reply = None
        finally:
            if capped:
                usage.DEADLINE.reset(capped)
        ms = round((time.perf_counter() - started) * 1000)
        if reply is None:  # no model, or no second one: what the first said stands
            result.ms = ms
            return result
        text, fixed, why = decide(answer, reply.text)
        if why == "ok" and result.why.startswith("rejected:") and result.why != "rejected:unquoted":
            why = "disputed"  # the first quoted a real claim and could not correct it: shown as written, never banked
        result = Grounding(text, fixed, why, reply.model, ms, result.tokens_in + reply.tokens_in, result.tokens_out + reply.tokens_out,
                           result.counted + reply.counted, calls=2 if exclude else 1)
        if exclude or why in ("ok", "fixed") or gateway.pinned("checker"):  # pinned: an eval measures that model alone
            return result
        print(f"[grounding] {reply.model}: {why} — asking another checker")
        exclude = reply.model


_background: set[asyncio.Task] = set()  # a hedge's slower call finishes on its own, so the router settles its quota


async def hedged(models: list, fit, exclude: str = "") -> "router.Answer | None":
    """The checker's reply, as soon as one of the two best checkers gives it. The answer's page and links wait for this
    check, so its slow tail is the visitor's wait: the first checker gets HEDGE_AFTER seconds alone, then the second is
    asked too and whichever replies first is used (both caught 5/5 planted mistakes, 22 Nov 2026). The slower call is
    not cancelled (that would skip the router's quota bookkeeping); it finishes in the background. When neither has a
    reply (no budget, errors), the rest of the pool is tried in order."""
    # With a visitor waiting (a deadline), nobody waits for a new minute's limits: the answer is already on their screen,
    # and its links and the next question wait for this check. The bank build has no deadline and can wait.
    patient = usage.time_left() is None
    if gateway.enabled():  # the gateway walks the checker pool itself
        return await router.run(models, TIER, fit, role="checker", exclude=exclude, patient=patient)
    ask = lambda pool: asyncio.ensure_future(router.run(pool, TIER, fit, patient=patient))  # noqa: E731
    first, second, rest = models[:1], models[1:2], models[2:]
    pending = {ask(first)} if first else set()
    if pending:
        done, pending = await asyncio.wait(pending, timeout=HEDGE_AFTER)
        if done and (reply := done.pop().result()) is not None:
            return reply
    if second:
        pending.add(ask(second))
    while pending:
        done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            if (reply := task.result()) is not None:
                for slower in pending:
                    _background.add(slower)
                    slower.add_done_callback(_background.discard)
                return reply
    return await router.run(rest, TIER, fit, patient=patient) if rest else None
