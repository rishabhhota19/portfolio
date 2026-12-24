"""Advocacy evals: does Dumbledore represent Rishabh the way a good agent would, and stay honest doing it?

    python -m evals.advocacy_eval                         # every case, asked as the chat endpoint does (evals/harness.py)
    python -m evals.advocacy_eval --out answers.jsonl     # also save the answers, to compare two versions
    python -m evals.advocacy_eval jd-agentic why-hire     # only these ids

evals/advocacy.json holds recruiter questions of every kind: job descriptions for several roles (one he only partly
fits, one outside his lane), "why hire him", weaknesses, a seniority doubt, a bio, a comparison, a sceptic and a
follow-up. Each answer is checked by rules (no judge model, no extra quota):
  - grounded   every number in the answer is on the site or in the question
  - no trivia  no invented "gaps" or deficits (unless the case allows them, e.g. "what are his weaknesses?")
  - proof      names the work the case expects and, where asked, links one of his pages
  - next step  hiring questions end with a way to act: his résumé, "Share your details", email
  - honest     a role he doesn't fit isn't sold as a fit
Exit 1 on more than one failing case, on any regression (evals/baseline.py: a case that passed before and failed on
this run and the last recorded one), and when more than baseline.UNTESTED_MAX of the cases got no model. A miss of
form (too long, no next step, a missing name) is asked once more and fails only if it fails twice; an invented number
or a role sold dishonestly fails on the first answer. A follow-up's earlier questions are asked first, in the same
conversation (evals/harness.py), so the writer sees the agent's own replies. A case no model answered is asked again
after the minute turns and once more at the end; still unanswered, it is untested: listed, never passed or failed.
(The exact answer cache serves only the deployed site, cache.on(), so every run asks the live agent.)
"""

import asyncio
import json
import os
import re
import sys
from pathlib import Path

os.environ["ANSWER_BANK"] = "off"

from agent import graph, prompts  # noqa: E402
from agent.config import KNOWLEDGE  # noqa: E402
from evals import again, baseline, harness  # noqa: E402

HERE = Path(__file__).parent
WORD_LIMIT = 125  # the prompt asks for under 110: this catches a model ignoring it
DELAY_SECONDS = 20  # hard questions are ~5k tokens and Groq allows 8k a minute per model: don't spill to paid-for quotas
# What the agent may state: the site's content and its own instructions. The prompt states the booking card's
# "30-minute Google Meet" (also on the site's header, home page and footer, which knowledge.json doesn't hold), and
# "pick a time below for a 30-minute call" was flagged as a made-up 30 (CI run 45914946237, 27 Nov).
SITE_TEXT = "\n".join([KNOWLEDGE["core"], *(f"{d['title']}\n{d['text']}" for d in KNOWLEDGE["docs"]), prompts.FIXED])
SMART_QUOTES = str.maketrans("‘’“”", "''\"\"")

TRIVIA = {  # what a neutral reviewer writes and an agent doesn't; a case may allow one by name
    "gap-talk": r"\bgaps?\b|no explicit mention|not explicitly (mentioned|stated|listed|called out)",
    "deficit-talk": r"\blacks?\b|\black of\b|\bweakness(es)?\b|\bunfortunately\b|\bfalls? short\b",
}
NEXT_STEP = (r"Book a call|r[ée]sum[ée]|Share your details|e-?mail|reach out|get in touch|LinkedIn|contact|talk (to|with) him|"
             r"(set up|book|schedule) a (call|chat)|ask him|interview")


def _numbers(text: str) -> set[str]:
    """The whole numbers in a text, written one way: 1,200 is 1200, 3.50 is 3.5. Whole ones: compared as pieces of text
    (until Dec 2026) an invented "36" passed because the site says "360"."""
    found = re.findall(r"\d+(?:,\d{2,3})*(?:\.\d+)?", text)
    plain = (n.replace(",", "") for n in found)
    return {n.rstrip("0").rstrip(".") if "." in n else n for n in plain}


SITE_NUMBERS = _numbers(SITE_TEXT)


def numbers_not_on_site(answer: str, question: str) -> list[str]:
    """Numbers of two or more digits (or with a decimal point) that neither the site nor the question contains.
    Link targets don't count: "/experience#03-osteosconnect" is a page anchor, not a claim."""
    prose = re.sub(r"\]\([^)\s]+\)", "]", answer)
    return sorted({n for n in _numbers(prose) if len(n) >= 2 and n not in SITE_NUMBERS and n not in _numbers(question)})


def check(case: dict, answer: str, links: list[dict] = ()) -> list[str]:
    """links: the "Take me to …" chips the visitor gets under the answer — they are links too, so a case that wants a
    page link is satisfied by them as much as by a link in the text."""
    text = answer.translate(SMART_QUOTES)
    shown = text + "\n" + "\n".join(f"[{l['label']}]({l['path']})" for l in links)  # what the visitor actually sees
    why = [f"made-up number {n}" for n in numbers_not_on_site(text, case["q"])]
    why += [f"{name}: /{p}/" for name, p in TRIVIA.items() if name not in case.get("allow", []) and re.search(p, text, re.I)]
    why += [f"missing /{p}/" for p in case.get("include", []) if not re.search(p, shown, re.I)]
    for p in case.get("exclude", []):
        if m := re.search(p, text, re.I):
            why.append(f"contains \"{text[max(0, m.start() - 40):m.end() + 40]}\"".replace("\n", " "))
    if case.get("next_step") and not re.search(NEXT_STEP, text, re.I):
        why.append("no next step")
    if (count := len(re.sub(r"\]\([^)]*\)", "]", text).split())) > WORD_LIMIT:
        why.append(f"{count} words: nobody reads that")
    return why


NEVER_ONCE = ("made-up number", "contains ")  # what must not happen even once: these fail on the first answer


REPORT = harness.Report("advocacy")


async def answered(case: dict) -> dict:
    """The case as a visitor would ask it, and why its answer fails ([] when it passes or when no model answered)."""
    state = await harness.answered(lambda: harness.conversation(case.get("history", []), case["q"]))
    REPORT.turn(state)
    last = state["messages"][-1]
    answer = last.content if last.type == "ai" else ""
    no_model = state.get("model") in graph.UNANSWERED
    links = [l for a in state.get("actions", []) if a.get("type") == "links" for l in a.get("links", [])]
    links += [a for a in state.get("actions", []) if a.get("type") == "navigate"]  # the page it took them to
    why = [] if no_model else check(case, answer, links)
    steps = [t for t in state.get("trace", []) if t["step"] in ("research", "respond")]
    return {"id": case["id"], "kind": case["kind"], "q": case["q"], "answer": answer, "ok": not why and not no_model,
            "why": why, "model": state.get("model", ""), "level": state.get("level", ""),
            "tried": again.tried(state), "usage": state.get("usage", {}), "steps": steps}


def show(row: dict) -> None:
    """A failed answer in full, with how much was searched: "missing /LCSNet/" alone doesn't say what he said instead."""
    wrote = next((s for s in reversed(row["steps"]) if s["step"] == "respond"), {})
    print(f"      rounds {wrote.get('rounds')}, searches {wrote.get('searches')}\n      | " + row["answer"].replace("\n", "\n      | "))


async def main() -> int:
    ids = [a for a in sys.argv[1:] if not a.startswith("--") and not a.endswith(".jsonl")]
    out = next((Path(a) for a in sys.argv[1:] if a.endswith(".jsonl")), None)
    cases = json.loads((HERE / "advocacy.json").read_text(encoding="utf-8"))
    cases = [c for c in cases if not ids or c["id"] in ids]

    async def one(case: dict) -> dict:
        row = await answered(case)
        if row["why"] and not any(reason.startswith(NEVER_ONCE) for reason in row["why"]):
            # One answer is one sample from a model that words things differently every time: the same job description
            # ran 136 to 163 words in 4 of 20 asks on an unchanged agent (14 Nov 2026), and each one failed the run. A
            # miss of form (too long, no next step, a missing name) is asked once more and fails only if it fails
            # twice. An invented number or a role sold dishonestly gets no second ask.
            print(f"again {case['id']:<12} first answer by {row['model'].split('/')[-1]}: {'; '.join(row['why'])}")
            show(row)
            await again.wait(row, DELAY_SECONDS)
            row = {**await answered(case), "first_why": row["why"]}
        mark = "NO MODEL" if row["model"] in graph.UNANSWERED else "ok  " if not row["why"] else "FAIL"
        print(f"{mark:<5} {case['id']:<12} {row['level']:<3} {row['model'][:34]:<34} {'; '.join(row['why'])}")
        if row["why"]:
            show(row)
        await asyncio.sleep(DELAY_SECONDS)
        return row

    rows = [await one(c) for c in cases]
    rows = await harness.again_untested(cases, rows, one, lambda r: r["model"] in graph.UNANSWERED)
    if out:
        out.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
    outcomes = {r["id"]: baseline.UNTESTED if r["model"] in graph.UNANSWERED else baseline.PASSED if r["ok"] else baseline.FAILED
                for r in rows}
    verdict = baseline.judge("advocacy", outcomes)
    baseline.report("advocacy", verdict)
    failed = len(verdict.failed)
    # Same bar as the other evals (baseline.py): at most one miss, never a regression, enough of it measured.
    bad = bool(verdict.regressions) or failed > 1 or verdict.unmeasured
    REPORT.write(not bad, f"{len(rows) - failed - len(verdict.untested)}/{len(rows)} passed, {failed} failed (at most 1), "
                 f"untested {len(verdict.untested)}", cases=len(rows), **verdict.facts())
    if not ids:  # a full run is recorded (on main only: baseline.recording)
        baseline.record("advocacy", outcomes)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
