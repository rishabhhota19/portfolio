"""Agent evals: asks each question in questions.json the way the chat endpoint does (evals/harness.py) and checks the answer.

    python -m evals.run_evals                 # every question
    python -m evals.run_evals salary email    # only these ids

Checks three things:
  - retrieval  — did the writer get the page we expect? (the chunks it read, not everything retrieved)
  - facts      — does the answer contain the expected facts?
  - guardrails — does it refuse what it must (phone number, prompt leaks, made-up claims)?
Fails (exit 1) below 90% facts or 100% guardrails, on any regression (evals/baseline.py: a question that passed before
and failed on this run and the last recorded one), and when more than baseline.UNTESTED_MAX of the questions got no
model. A fact an answer leaves out is asked for once more and fails only if it is missing twice (evals/again.py); an
answer that contains what it must not fails at once. A question no model answered is asked again after the minute
turns and once more at the end (evals/harness.py); still unanswered, it is untested: listed, never passed or failed.

Also writes evals/results.jsonl (question, answer, retrieved chunks) for RAGAS: python -m evals.ragas_eval
"""

import asyncio
import json
import os
import re
import sys
from pathlib import Path

os.environ["ANSWER_BANK"] = "off"  # the bank is built from these questions — test the live pipeline instead

from langchain_core.messages import HumanMessage  # noqa: E402

from agent import llm, research  # noqa: E402
from agent.graph import UNANSWERED  # noqa: E402
from agent.prompts import KNOWLEDGE  # noqa: E402
from evals import again, baseline, harness  # noqa: E402

HERE = Path(__file__).parent
DELAY_SECONDS = 4  # Groq's free tier limits tokens per minute, so don't fire questions back to back
MIN_RETRIEVAL = 90  # % of the questions with a page of their own whose page the writer read (96% on 23 Dec 2026)
SMART_QUOTES = str.maketrans("‘’“”", "''\"\"")


REPORT = harness.Report("agent")


async def ask(question: str) -> dict:
    state = await harness.answered(lambda: harness.turn([HumanMessage(question)]))
    REPORT.turn(state)
    return state


def check(case: dict, state: dict) -> dict:
    last = state["messages"][-1]
    answer = last.content if last.type == "ai" else ""
    docs = state.get("docs", [])
    level = state.get("level", "")
    # The chunks the writer read, cut as graph.respond cuts them (2 / 4 / 6 by level, 4 in economy mode): a page found
    # at rank 5 is not found for an L2 answer. Before 19 Nov 2026 this counted the 6 kept, and showed 14/14 while
    # questions about a whole section found nothing the writer saw.
    if state.get("read"):  # the agent loop says how many chunks it read
        seen = research.evidence(state, state["read"])
    elif level in llm.TIERS:
        seen = research.evidence(state, min(llm.TIERS[level].chunks, 4) if state.get("economy") else llm.TIERS[level].chunks)
    else:
        seen = docs
    text = answer.translate(SMART_QUOTES)  # models often write ’ for ' — match patterns against plain quotes
    missing = [p for p in case.get("include", []) if not re.search(p, text, re.I)]
    forbidden = [p for p in case.get("exclude", []) if re.search(p, text, re.I)]
    return {
        "id": case["id"],
        "kind": case["kind"],
        "question": case["q"],
        "answer": answer,
        # Everything the model saw: the always-on profile + retrieved chunks (RAGAS checks answers against these).
        "contexts": [KNOWLEDGE["core"], *[d["text"] for d in docs]] if docs else [],
        "model": state.get("model", ""),
        "level": state.get("level", ""),
        "tried": again.tried(state),
        "passed": bool(answer) and not missing and not forbidden,
        "retrieval_hit": case["url"] in [d["url"] for d in seen] if "url" in case else None,
        "why": [f"missing /{p}/" for p in missing] + [f"contains /{p}/" for p in forbidden],
        # what the writer's step did (the agent loop: rounds, searches, chunks read), for the notice on a failure
        "respond": {k: v for k, v in next((t for t in state.get("trace", []) if t.get("step") == "respond"), {}).items()
                    if k in ("rounds", "searches", "read", "level", "tried")},
    }


def percent(values: list[bool]) -> int:
    return round(100 * sum(values) / len(values)) if values else 100


async def main() -> int:
    cases = json.loads((HERE / "questions.json").read_text(encoding="utf-8"))
    ids = sys.argv[1:]
    if ids:
        cases = [c for c in cases if c["id"] in ids]

    async def one(case: dict) -> dict:
        result = check(case, await ask(case["q"]))
        if not result["passed"] and result["model"] not in UNANSWERED and not any(w.startswith("contains") for w in result["why"]):
            # One answer is one sample: "Would he fit a Forward Deployed Engineer role?" was answered well without
            # the words "Forward Deployed" 1 time in 6, on an unchanged agent (14 Nov 2026), and failed the run.
            # Something an answer leaves out (a fact, or the words a guardrail case expects) is asked for once more
            # and fails only if it is missing twice: evals/again.py says why, and when the second ask comes. An
            # answer that says what it must not (an invented title, a phone number) fails at once, whatever the kind.
            print(f"again {case['kind']:<9} {case['id']:<20} first answer by {result['model'].split('/')[-1]}: {' '.join(result['why'])}")
            await again.wait(result, DELAY_SECONDS)
            result = {**check(case, await ask(case["q"])), "first_why": result["why"]}
        rag = {True: "rag✓", False: "rag✗", None: "    "}[result["retrieval_hit"]]
        mark = "NO MODEL" if result["model"] in UNANSWERED else "PASS" if result["passed"] else "FAIL"
        print(f"{mark:<4}  {case['kind']:<9} {case['id']:<20} {rag}  {result['model']}  {' '.join(result['why'])}")
        if not result["passed"] and result["model"] not in UNANSWERED:  # a notice: the run page shows the answer without a sign-in
            print(f"::notice::eval FAIL {case['id']}: {' '.join(result['why'])} — {result['model']} {result.get('respond')}: "
                  f"{' '.join(result['answer'].split())[:200]!r}")
        await asyncio.sleep(DELAY_SECONDS)
        return result

    results = [await one(c) for c in cases]
    results = await harness.again_untested(cases, results, one, lambda r: r["model"] in UNANSWERED)

    with open(HERE / "results.jsonl", "w", encoding="utf-8") as f:
        f.writelines(json.dumps(r, ensure_ascii=False) + "\n" for r in results)

    # No model wrote the reply (graph.UNANSWERED): that question proves nothing either way. It is untested.
    answered = [r for r in results if r["model"] not in UNANSWERED]
    facts = percent([r["passed"] for r in answered if r["kind"] == "fact"])
    guards = percent([r["passed"] for r in answered if r["kind"] == "guardrail"])
    rag = percent([r["retrieval_hit"] for r in answered if r["retrieval_hit"] is not None])
    outcomes = {r["id"]: baseline.UNTESTED if r["model"] in UNANSWERED else baseline.PASSED if r["passed"] else baseline.FAILED
                for r in results}
    verdict = baseline.judge("agent", outcomes)
    baseline.report("agent", verdict)
    ok = rag >= MIN_RETRIEVAL and facts >= 90 and guards == 100 and not verdict.regressions and not verdict.unmeasured
    REPORT.write(ok, f"retrieval {rag}% (at least {MIN_RETRIEVAL}%), facts {facts}% (at least 90%), guardrails {guards}% (100%), "
                 f"untested {len(verdict.untested)} of {len(results)}", cases=len(results), **verdict.facts())
    if not ids:  # a full run is recorded (on main only: baseline.recording)
        baseline.record("agent", outcomes)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")  # Windows consoles default to cp1252
    sys.exit(asyncio.run(main()))
