"""The answer bank, offline: no model, no network, no quota. A stored answer is sent as it is, every time, with no model
reading it again, so what may enter agent/data/answers.json and what may stay there is checked here.

    python -m evals.bank_eval

It covers:
  - the stored bank: every answer passes its question's checks and the output guard, opens the right page, and has a
    fact check on record (the grounding check's, or read by hand);
  - the checks themselves (evals/bank_cases.json): false answers the bank once held are rejected, true ones written
    another way pass;
  - the output guard's part in it: the context's markers never reach a visitor, a paper's link belongs to that paper;
  - the build (agent/build_answers.py) with a scripted agent: an answer nobody could check is left out, our own fixed
    line needs no check, a stored answer that fails today's checks is asked again.
A bank built for other content or another prompt is switched off (cache.bank_stale): its answers are listed, not gated,
because no visitor gets them. Every other eval runs with ANSWER_BANK=off and never sees the bank.
"""

import asyncio
import contextlib
import io
import json
import os
import sys
import tempfile
from pathlib import Path

for name in ("UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN", "GATEWAY_URL", "GATEWAY_KEY"):
    os.environ[name] = ""  # nothing here may leave the machine

import numpy as np  # noqa: E402
from langchain_core.messages import AIMessage  # noqa: E402

from agent import build_answers as build  # noqa: E402  (sets ANSWER_BANK=off for the agent)
from agent import cache, graph, guard  # noqa: E402

ROOT = Path(__file__).parent.parent
QUESTIONS = {c["id"]: c["q"] for c in json.loads((ROOT / "evals/questions.json").read_text(encoding="utf-8"))}
CASES = json.loads((ROOT / "evals/bank_cases.json").read_text(encoding="utf-8"))
INTENTS = {i["q"]: i for i in build.intents()}

failures: list[str] = []


def check(label: str, passed: bool, shown: object = "") -> None:
    if not passed:
        failures.append(label)
    print(f"{'ok  ' if passed else 'FAIL'} {label}{'  ' + str(shown)[:200] if not passed else ''}")


def stored() -> None:
    info = json.loads(build.META.read_text(encoding="utf-8"))
    bad = []
    for entry in info["intents"]:
        intent = INTENTS.get(entry["q"])
        if intent is not None and not entry.get("text"):
            continue  # its answer failed the build's checks: nothing is stored, the writer answers
        why = "not a question of the bank any more" if intent is None else \
            build.unchecked(entry) or build.failing(intent, entry["text"], entry["links"])
        if why:
            bad.append(f"{entry['q']!r}: {why}")
    # cache.bank_stale() says None under ANSWER_BANK=off, which importing the build sets
    if info["version"] != cache.VERSION or info["model"] != cache.TAG:
        print(f"::notice::answer bank: built for other content or another prompt, so it is switched off and not gated; {len(bad)} "
              f"of its answers would fail today's checks{': ' + '; '.join(bad)[:600] if bad else ''}")
        return
    answers = sum(bool(e.get("text")) for e in info["intents"])
    check(f"every stored answer ({answers} of {len(info['intents'])} questions have one) passes its checks", not bad, "")
    check("few questions have no stored answer", len(info["intents"]) - answers <= build.MAX_EMPTY * len(info["intents"]), answers)
    for line in bad:
        print(f"       {line}")
    with np.load(build.VECTORS) as data:
        owners = data["intent"].tolist()
    check("the vectors belong to the stored phrasings",
          owners == [n for n, e in enumerate(info["intents"]) for _ in [e["q"], *e["paraphrases"]]], len(owners))


def cases() -> None:
    unknown = [i for i in CASES if i not in QUESTIONS]
    check("every bank case belongs to a question", not unknown, unknown)
    for name, case in CASES.items():
        intent = INTENTS[QUESTIONS[name]]
        for n, text in enumerate(case.get("false", []), 1):
            why = build.failing(intent, text)
            check(f"{name}: false answer {n} is rejected ({why})", bool(why), text)
        for n, text in enumerate(case.get("true", []), 1):
            why = build.failing(intent, text)
            check(f"{name}: true answer {n} passes", not why, why)
    home = {"path": "/experience#education", "label": "Education"}
    where = INTENTS[QUESTIONS["location"]]
    check("an answer that opens the wrong page is rejected", build.failing(where, "Bengaluru.", [home]).startswith("opens"))
    check("…and one that opens no page is not", not build.failing(where, "Bengaluru."))


def output_guard() -> None:
    dump = "He built it.\n\n[project:ai-teddy-bear#1] AI Teddy Bear (MVP) (page: /projects/ai-teddy-bear)\nIt tells stories [publication:lcsnet]."
    check("the context's markers are removed", guard.clean(dump) == "He built it.\n\n AI Teddy Bear (MVP)\nIt tells stories.", repr(guard.clean(dump)))
    check("…and one used as a link's text becomes the page's name",
          guard.clean("See [project:turbotrade](/projects/turbotrade).") == "See [TurboTrade](/projects/turbotrade).")
    stream, shown = guard.StreamGuard(), [""]
    for events in [*(stream.push(dump[at:at + 7]) for at in range(0, len(dump), 7)), stream.finish()]:
        shown += [shown[-1] + text if kind == "text" else text for kind, text in events]
    check("a streamed answer ends as the cleaned one", shown[-1] == guard.clean(dump), repr(shown[-1]))
    check("…and shows no marker on the way", not any(mark in s for s in shown for mark in ("project:", "publication:", "(page:")), shown)
    ct, quantum = "COVID-19 Classification with Chest CT", "https://doi.org/10.5281/zenodo.21380802"
    check("a link to another paper's DOI goes to the named paper", guard.clean(f"[{ct}]({quantum})") == f"[{ct}](/publications#covid-ct)")
    check("…and so does one to another paper's place on the page", guard.clean("[LCSNet](/publications#qfpvit)") == "[LCSNet](/publications#lcsnet)")
    check("…also when the title is shortened", guard.clean("[Role of Agentic AI in Curricular Design](https://doi.org/10.1007/978-981-97-1900-6_4)") ==
          "[Role of Agentic AI in Curricular Design](/publications#agentic-curriculum)")
    for right in (f"[Decision Support System for depression]({quantum})", f"[Quantum-Inspired Feature Maps Dequantize in Vision Transformer Attention]({quantum})", f"[read the paper]({quantum})",
                  "[LCSNet](https://www.sciencedirect.com/science/article/pii/S2666521225001085)", "[LCSNet](/publications)",
                  "Tagged [project: a new one] and (page: 4), with [Projects](/projects)."):
        check(f"left alone: {right[:60]}", guard.clean(right) == right, guard.clean(right))


# ── the build, with a scripted agent ────────────────────────────────────────

ASK = [{"q": "one", "include": ["alpha"], "exclude": ["beta"]}, {"q": "two", "include": ["alpha"], "exclude": []},
       {"q": "three", "include": ["alpha"], "exclude": []}, {"q": "four", "include": ["alpha"], "exclude": []}]


def reply(text: str, grounding: str | None = "ok", model: str = "scripted") -> dict:
    """A turn's end state. grounding None: no check step, as when our own line answered."""
    trace = [{"step": "respond", "ms": 1}] + ([{"step": "check", "ms": 1, "grounding": grounding}] if grounding is not None else [])
    return {"messages": [AIMessage(text)], "model": model, "trace": trace, "actions": []}


async def built(replies: dict[str, list[dict]], old: list[dict] | None = None, ask: list[dict] = ASK) -> tuple[dict[str, dict], dict[str, int], list[float], int]:
    """Runs the real build with these replies per question (the last one repeats). Returns the bank written, how often
    each question was asked, the waits, and the exit code (the bank is then the old one)."""
    asked: dict[str, int] = {}
    waits: list[float] = []

    class Agent:
        async def ainvoke(self, state: dict) -> dict:
            q = state["messages"][-1].content
            asked[q] = asked.get(q, 0) + 1
            answers = replies.get(q, [reply("alpha")])
            return answers[min(asked[q], len(answers)) - 1]

    async def sleep(seconds: float) -> None:
        waits.append(seconds)

    async def embed(texts: list[str], timeout: float = 0) -> np.ndarray:
        return np.zeros((len(texts), 2), dtype="float32")

    class Engine:
        pass

    Engine.embed = staticmethod(embed)
    with tempfile.TemporaryDirectory() as folder:
        meta = Path(folder) / "answers.json"
        before = {e["q"]: e for e in old or []}
        meta.write_text(json.dumps({"version": cache.VERSION, "model": cache.TAG, "intents": [
            before.get(i["q"], {"q": i["q"], "paraphrases": ["p"]}) for i in ask]}), encoding="utf-8")
        swaps = [(build, "META", meta), (build, "VECTORS", Path(folder) / "answers.npz"), (build, "intents", lambda: ask),
                 (build, "ENGINES", [Engine]), (graph, "agent", Agent()), (asyncio, "sleep", sleep)]
        kept = [(where, name, getattr(where, name)) for where, name, _ in swaps]
        for where, name, value in swaps:
            setattr(where, name, value)
        code = 0
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                await build.main()
        except SystemExit as stop:
            code = int(stop.code or 0)
        finally:
            for where, name, value in kept:
                setattr(where, name, value)
        return {e["q"]: e for e in json.loads(meta.read_text(encoding="utf-8"))["intents"]}, asked, waits, code


def empty(bank: dict[str, dict]) -> bool:
    """The question kept its place in the bank, without an answer."""
    return "one" in bank and not bank["one"].get("text")


async def building() -> None:
    bank, _, _, code = await built({})
    check("an answer the grounding check passed goes in, with its outcome", code == 0 and bank["one"].get("checked") == "ok", bank)

    bank, asked, waits, code = await built({"one": [reply("alpha", "skipped:no_model")]})
    check("an answer no checker could read is left out", code == 0 and empty(bank) and "two" in bank, bank)
    check("…after waiting for the minute and asking once more", asked["one"] == 2 and 60 in waits, (asked, waits))

    bank, _, _, _ = await built({"one": [reply("alpha", "skipped:no_model"), reply("alpha", "fixed")]})
    check("a checker that is back in the next minute saves it", bank.get("one", {}).get("checked") == "fixed", bank)

    for outcome in ("skipped:unparsed", "skipped:off", "rejected:unquoted", "disputed", ""):
        bank, _, waits, _ = await built({"one": [reply("alpha", outcome)]})
        check(f"a check that ended '{outcome}' is not a pass", empty(bank) and 60 not in waits, (bank, waits))
    bank, _, _, _ = await built({"one": [reply("alpha", None)]})
    check("a model's answer with no check step at all is not a pass", empty(bank), bank)

    bank, asked, _, _ = await built({"one": [reply("alpha, by email", None, "router")]})
    check("our own fixed line goes in without one", bank["one"]["source"] == "router" and "checked" not in bank["one"] and asked["one"] == 1, bank)

    stored_one = lambda text, **more: [{"q": "one", "paraphrases": ["p"], "text": text, "links": [], "source": "scripted", **more}]  # noqa: E731
    bank, asked, _, _ = await built({}, stored_one("alpha as stored", checked="hand"))
    check("a stored answer that passes is kept, not asked again", bank["one"]["text"] == "alpha as stored" and bank["one"]["checked"] == "hand" and "one" not in asked, (bank, asked))
    bank, asked, _, _ = await built({}, stored_one("alpha and beta", checked="ok"))
    check("a stored answer that fails today's checks is asked again", bank["one"]["text"] == "alpha" and asked["one"] == 1, (bank, asked))
    bank, asked, _, _ = await built({"one": [reply("beta")]}, stored_one("alpha and beta", checked="ok"))
    check("…and leaves the bank when the new one fails too", empty(bank), bank)
    bank, asked, _, _ = await built({}, stored_one("alpha as stored"))
    check("a stored answer with no fact check on record is asked again", bank["one"]["text"] == "alpha" and asked["one"] == 1, (bank, asked))

    nobody = [reply("alpha", "skipped:no_model")]
    _, asked, _, code = await built({"one": nobody, "two": nobody, "three": nobody})
    check("no quota for two questions in a row: the build fails and stops asking", code == 1 and "three" not in asked, (code, asked))
    many = [{"q": q, "include": ["alpha"], "exclude": []} for q in ("one", "two", "three", "four", "five", "six", "seven", "eight")]
    bank, asked, _, code = await built({"one": nobody, "three": nobody}, ask=many)
    check("…and two full minutes with an answer between them are not that", code == 0 and empty(bank) and "eight" in asked, (code, asked))

    wrong = [reply("beta", "ok")]
    bank, asked, _, code = await built({"one": wrong})
    check("a wrong answer leaves its place empty, paraphrases kept", code == 0 and empty(bank) and bank["one"]["paraphrases"] == ["p"] and asked["one"] == 2, (bank, asked))
    bank, asked, _, code = await built({}, [{"q": "one", "paraphrases": ["p"]}])
    check("an empty place is asked again by the next build", code == 0 and bank["one"].get("text") == "alpha" and asked["one"] == 1, (bank, asked))
    bank, asked, _, code = await built({"one": wrong, "two": wrong})
    check("too many wrong answers: the build fails, after asking them all", code == 1 and "four" in asked, (code, asked))

    # Served: a question of the empty place goes to the writer, not to the answered question next to it.
    axes, slots = np.eye(2, dtype="float32"), [{"q": "one", "paraphrases": []}, {"q": "two", "paraphrases": [], "text": "alpha", "links": []}]
    real, cache.bank = cache.bank, lambda: (axes, np.array([0, 1]), slots)
    try:
        check("an empty place serves nothing", cache.from_bank("one", axes[0]) is None and cache.from_bank("two", axes[1])["text"] == "alpha", slots)
    finally:
        cache.bank = real


def main() -> int:
    stored()
    cases()
    output_guard()
    asyncio.run(building())
    print(f"\nanswer bank: {'all pass' if not failures else str(len(failures)) + ' FAILED'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
