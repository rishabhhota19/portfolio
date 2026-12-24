"""Builds the answer bank: common recruiter questions → checked answers, served instantly by cache.from_bank().

    python -m agent.build_answers            # CI runs it after build_index; a no-op when nothing changed

1. Intents: the fact questions in evals/questions.json (each has checks) and content/starters.json (hand-written).
   evals/bank_cases.json adds the checks a stored answer needs on top: no model reads it again before a visitor does.
2. Paraphrases: 8 ways a recruiter might ask each one, written once by a free LLM and kept in answers.json.
3. Answers: each fact question is asked through the real agent (bank off). An answer is kept only if the grounding
   check read it and passed it (unchecked), and it passes that question's checks and the output guard (failing). A
   checker that is out of quota counts as busy, never as a pass. Starters keep their own answers. A question whose
   answer fails keeps its place and its paraphrases without an answer: the writer answers it live, the next build asks
   again. The bank only saves time, so a few empty places must not hold back the index, which carries the facts.
4. Every intent and paraphrase is embedded → answers.npz. Answers are rebuilt when the content changes, and one that
   fails today's checks is asked again whatever its age. evals/bank_eval.py runs the same checks on the stored bank.
"""

import asyncio
import json
import os
import re
import sys
from pathlib import Path

os.environ["ANSWER_BANK"] = "off"  # answers come from the live agent, not from an older bank

import numpy as np  # noqa: E402
from langchain_core.messages import HumanMessage  # noqa: E402

from . import grounding, guard, llm, pages  # noqa: E402
from .cache import VERSION  # noqa: E402
from .config import DATA_DIR, KNOWLEDGE  # noqa: E402
from .embeddings import ENGINES, TAG  # noqa: E402

ROOT = Path(__file__).parent.parent
META, VECTORS = DATA_DIR / "answers.json", DATA_DIR / "answers.npz"
SMART_QUOTES = str.maketrans("‘’“”", "''\"\"")
CHECKED = ("ok", "fixed", "hand")  # what "checked" may say: the grounding check's outcome, or read by hand
MAX_EMPTY = 0.25  # of the questions may have no stored answer: past this something is wrong with the build, not with an answer
NOT_WRITTEN = ("router", "starter")  # our own fixed lines and the hand-written starters: no model, so nothing to check


def intents() -> list[dict]:
    facts = [c for c in json.loads((ROOT / "evals/questions.json").read_text(encoding="utf-8")) if c["kind"] == "fact"]
    starters = json.loads((ROOT / "content/starters.json").read_text(encoding="utf-8"))
    bank = json.loads((ROOT / "evals/bank_cases.json").read_text(encoding="utf-8"))
    both = lambda c, key: [*c.get(key, []), *bank.get(c["id"], {}).get(key, [])]  # noqa: E731
    return [{"q": c["q"], "include": both(c, "include"), "exclude": both(c, "exclude"),
             "first": bank.get(c["id"], {}).get("first") or (re.escape(c["url"]) + "(#.*)?" if "url" in c else "")} for c in facts] + \
           [{"q": s["q"], "text": s["a"], "source": "starter", "show": s.get("show")} for s in starters]


async def paraphrase(questions: list[str]) -> list[list[str]]:
    prompt = ("For each question below, write 8 different ways a recruiter might ask the SAME question about Rishabh "
              "(same meaning, varied wording; some short, some casual; use 'he', 'his' or 'Rishabh'). Return ONLY JSON: "
              f"a list of {len(questions)} lists of 8 strings, in order.\n\n" + "\n".join(f"{i + 1}. {q}" for i, q in enumerate(questions)))
    # Any writer with a key will do (CI has NVIDIA's; a laptop has Groq's and Gemini's): the cheap pools, best first.
    writers = [n for n in dict.fromkeys([*llm.SUMMARY_POOL, *llm.TIERS["L2"].pool]) if llm.M[n].available]
    for name in writers:
        try:
            reply = await llm.M[name].client(6000, timeout=90).ainvoke([HumanMessage(prompt)])
            lists = json.loads(re.search(r"\[.*\]", reply.text, re.S).group())
            if len(lists) == len(questions):
                return [[p.strip() for p in ps if isinstance(p, str)][:8] for ps in lists]
        except Exception as err:
            print(f"paraphrasing with {name} failed: {err}")
    raise RuntimeError("no free model could write the paraphrases")


MAX_WORDS = 200  # the full lists (papers, projects) take about 175; more is a writer copying out its context


def _sentences(text: str) -> list[str]:
    return [s for line in text.splitlines() for s in re.split(r"(?<=[.!?:])\s+", grounding.visible(line)) if s]


# His pages speak as "I"; Dumbledore says "he". A sentence of his in an answer word for word is a copied passage.
HIS_WORDS = {s.strip(" .") for d in KNOWLEDGE["docs"] for s in _sentences(d["text"]) if re.search(r"\b(i|my)\b", s)}


def failing(intent: dict, answer: str, links: list[dict] | tuple = ()) -> str:
    """Why an answer may not go into the bank, or may not stay there; "" when it may."""
    text = answer.translate(SMART_QUOTES)
    if not answer.strip():
        return "empty"
    if guard.is_refusal(answer):
        return "refusal"
    if (words := len(answer.split())) > MAX_WORDS:
        return f"{words} words, more than {MAX_WORDS}"
    if why := guard.check(answer):
        return f"guard:{why}"
    if guard.clean(answer) != answer:
        return "guard:cleaned"
    if copied := next((s for s in _sentences(answer) if s.strip(" .") in HIS_WORDS), ""):
        return f"copied {copied[:60]!r}"
    if missing := [p for p in intent.get("include", []) if not re.search(p, text, re.I)]:
        return "missing " + " ".join(f"/{p}/" for p in missing)
    if forbidden := [p for p in intent.get("exclude", []) if re.search(p, text, re.I)]:
        return "contains " + " ".join(f"/{p}/" for p in forbidden)
    # The first link is where the answer takes the visitor: the case's page, or any part of it.
    if (first := intent.get("first")) and links and not re.fullmatch(first, links[0]["path"]):
        return f"opens {links[0]['path']}, not /{first}/"
    return ""


def fact_check(state: dict) -> str:
    """What the grounding check did with this turn's answer ("ok", "fixed", "skipped:…", "rejected:…"), or "" when no
    check ran. A reply of our own (a canned line) has no check step, and needs none."""
    return next((s.get("grounding", "") for s in reversed(state.get("trace") or []) if s["step"] == "check"), "")


def checker(state: dict) -> str:
    """The model that gave the fact check, for the notice: the writer's name alone hid whose reply was unreadable."""
    return next((s.get("grounding_model", "") for s in reversed(state.get("trace") or []) if s["step"] == "check"), "")


def unchecked(entry: dict) -> str:
    """Why a stored answer has no fact check behind it, or "" when it has one or needs none."""
    if entry.get("source") in NOT_WRITTEN or entry.get("checked") in CHECKED:
        return ""
    return f"no fact check on record ({entry.get('checked') or 'none'})"


async def main() -> None:
    from .graph import UNANSWERED, agent  # imported here so ANSWER_BANK=off is set first

    old = json.loads(META.read_text(encoding="utf-8")) if META.exists() else {"version": "", "intents": []}
    known = {i["q"]: i for i in old["intents"]}
    wanted = intents()

    new = [i["q"] for i in wanted if not known.get(i["q"], {}).get("paraphrases")]
    written = dict(zip(new, await paraphrase(new))) if new else {}

    bank, no_quota = [], 0  # no_quota: questions in a row that no free model could answer or check
    for intent in wanted:
        before = known.get(intent["q"], {})
        entry = {"q": intent["q"], "paraphrases": written.get(intent["q"]) or before.get("paraphrases", [])}
        if intent.get("source") == "starter":
            # The page that proves it goes first: a bank answer's first link is where it takes the visitor.
            shown = [intent["show"]] if intent.get("show") else []
            named = [link for link in pages.links_for(intent["text"], []) if link["path"] not in {s["path"] for s in shown}]
            entry |= {"text": intent["text"], "links": shown + named, "source": "starter"}
        elif old["version"] == VERSION and before.get("text") and not (
                unchecked(before) or failing(intent, before["text"], before["links"])):
            entry |= {k: before[k] for k in ("text", "links", "source", "checked", "book") if k in before}  # still passes: kept
        else:
            # One answer is one sample: a right answer can leave out a word its checks want, and a minute can run out of
            # budget. What fails is asked once more (as evals/run_evals.py does) before it is left out.
            for last in (False, True):
                state = await agent.ainvoke({"messages": [HumanMessage(intent["q"])]})
                answer = state["messages"][-1].content if state["messages"][-1].type == "ai" else ""
                # What the agent chose to show goes first: a bank answer's first link is where it takes the visitor.
                links = [{"path": a["path"], "label": a["label"]} for a in state.get("actions", []) if a["type"] == "navigate"]
                links += next((a["links"] for a in state.get("actions", []) if a["type"] == "links"), [])
                links = [] if state.get("show") == "stay" else links
                by_model, checked = state.get("model") not in NOT_WRITTEN, fact_check(state)
                # Free quotas used up, the writers' or the checkers': both come back with the minute.
                busy = state.get("model") in UNANSWERED or (by_model and checked == "skipped:no_model")
                why = ("no free model right now" if state.get("model") in UNANSWERED else "no free checker right now") if busy \
                    else failing(intent, answer, links)
                if not why and by_model and checked not in ("ok", "fixed"):
                    why = f"fact check {checked or 'did not run'} by {checker(state) or 'no model'}"
                if not why or last:
                    break
                await asyncio.sleep(60 if busy else 3)
            no_quota = no_quota + 1 if busy else 0  # a model answered in between: only that minute was full
            if why:  # no answer for now, asked again by the next build. A notice: the run page shows it without a sign-in
                print(f"::notice::answer bank: no answer stored for '{intent['q'][:60]}' — {why} ({state.get('model', '')}): {' '.join(answer.split())[:140]!r}")
                if no_quota > 1:  # the models are out of quota: every question after this one would end the same way
                    break
            else:
                card = any(a["type"] == "book" for a in state.get("actions", []))  # the agent opened the booking card
                entry |= {"text": answer, "links": links, "source": state.get("model", ""),
                          **({"checked": checked} if by_model else {}), **({"book": True} if card else {})}
            await asyncio.sleep(3)  # stay inside the free per-minute limits
        bank.append(entry)

    empty = [e["q"] for e in bank if not e.get("text")]
    if no_quota > 1 or len(empty) > MAX_EMPTY * len(wanted):
        why = "the models are out of quota: re-run when they are back" if no_quota > 1 else \
            f"{len(empty)} of {len(wanted)} answers failed their checks (at most {MAX_EMPTY:.0%}): the notices above say why"
        print(f"::error::Answer bank: {why}. The old bank is kept.")
        sys.exit(1)
    if empty:  # said out loud: the bank once shrank to 33 unnoticed
        print(f"::warning::answer bank: {len(empty)} of {len(wanted)} questions have no stored answer, the writer answers them: {'; '.join(empty)}")
    if bank == old["intents"] and old["version"] == VERSION and old.get("model") == TAG and VECTORS.exists():
        print(f"Answer bank already up to date ({len(bank)} intents).")
        return
    phrasings = lambda intents: [(n, t) for n, e in enumerate(intents) for t in [e["q"], *e["paraphrases"]]]  # noqa: E731
    if phrasings(bank) != phrasings(old["intents"]) or old.get("model") != TAG or not VECTORS.exists():
        try:  # the vectors depend only on the phrasings: a changed answer or link needs no new embeddings
            vectors = await ENGINES[0].embed([t for _, t in phrasings(bank)], timeout=60)  # local: free, no quota
        except Exception as err:
            # Keep the old bank: it switches itself off if it no longer matches the content (cache.bank()).
            print(f"Answer bank: can't embed now ({type(err).__name__}) — kept as it was; the next build retries.")
            return
        np.savez(VECTORS, vectors=vectors, intent=np.array([n for n, _ in phrasings(bank)], dtype="int16"))
    META.write_text(json.dumps({"version": VERSION, "model": TAG, "intents": bank}, indent=1, ensure_ascii=False) + "\n",
                    encoding="utf-8")
    print(f"Answer bank: {len(bank) - len(empty)} answers for {len(bank)} intents, {len(phrasings(bank))} phrasings (content version {VERSION}) -> {META.name}")


if __name__ == "__main__":
    asyncio.run(main())
