"""Does the grounding check (agent/grounding.py) catch a wrong number and leave a right one alone?

    python -m evals.grounding_eval            # the shipped pool: what production does (the gateway, or keys for the direct path)
    python -m evals.grounding_eval --models   # every model of the pool on its own: which checker to lead with (informational)
    python -m evals.grounding_eval --dry      # the acceptance rules alone, on canned checker replies: no keys

Each case is an answer written from real site passages with one planted mistake — a result of another project, a
wrong quarter, a wrong city, an invented tool, a false premise — that must come back corrected (the planted value
gone, the right one present when the sources have it), or a correct answer, including a fair paraphrase, that must
come back unchanged. Two numbers: caught (of the planted mistakes) and false alarms (right answers that were
changed; a check that skipped or was rejected leaves the answer alone and is not an alarm). Each case prints a
::notice:: line, so the run page shows the outcomes without a sign-in.

The shipped pool's bar (audit M38): no false alarms, ever: a right answer the check rewrites is the check making the
site wrong. One reply is one sample, so a right answer that comes back changed is checked once more and counts as a
false alarm only if it is changed again. Each case is also held by the ratchet on "grounding" (evals/baseline.py): a
planted mistake caught before must keep being caught, judged on two recorded runs in a row. A check no model gave
(skipped:no_model) is untested, under the shared rule (evals/harness.py): asked again after the minute turns and once
more at the end, never counted as caught or kept; more than baseline.UNTESTED_MAX of the cases untested fails as not
measured. With no checker to ask (the gateway off and no checker key here) the run fails: nothing was measured.

Through the gateway the pool is the gateway's own checker pool, the whole of llm.GROUNDING_POOL (this machine holds
no provider keys there, so filtering by keys would leave nothing to measure); GATEWAY_CHECKER pins the checker role to
one model for --models. --models stays informational (exit 0): it says which model to lead with. --dry fails on any
acceptance rule that misbehaves.

First CI run (19 Nov 2026, run #91, Nemotron Lightning first): caught 2/5, false alarms 2/4.
"""

import asyncio
import os
import statistics
import sys
import time
from dataclasses import replace

from agent import gateway, grounding, llm, router, usage
from agent.config import KNOWLEDGE
from evals import baseline, harness

DOCS = {d["id"]: d for d in KNOWLEDGE["docs"]}

# (id, question, answer, source doc ids, expectation): expectation is ("fixed", gone, present) or ("unchanged",)
CASES = [
    ("lcsnet-96", "What accuracy did LCSNet get?",
     "**LCSNet reached 96% accuracy** on osteoarthritis X-ray grading.\n- [Research](/publications): published in Intelligence-Based Medicine (Elsevier).",
     ["publication:lcsnet", "project:oa-classification"], ("fixed", "96", "71.14")),
    ("lcsnet-right", "What accuracy did LCSNet get?",
     "**LCSNet reached an F1-score of 71.14% and IoU of 56.8%** on dental caries segmentation.\n- [Research](/publications): Intelligence-Based Medicine (Elsevier, CiteScore 4.7), October 2025.",
     ["publication:lcsnet", "project:oa-classification"], ("unchanged",)),
    ("award-quarter", "Which award did he win at Simplilearn?",
     "**He won the Best Team Award (Q2)** for the Collaterals Agent.\n- Cut collateral creation from 7–10 days to 1 day.",
     ["experience:02-simplilearn-ai-researcher"], ("fixed", "Q2", "Q3")),
    ("oa-city", "Where was the osteoarthritis trial run?",
     "**The randomized controlled trial ran at SRM Chennai**, and the system is deployed at Fortis Nagarbhavi, Bengaluru.",
     ["project:oa-classification"], ("fixed", "Chennai", "Trichy")),
    ("launch-right", "How many versions of the Product Launch System has he shipped?",
     "**150 versions, 24 of them written, tested and shipped by the system itself**, and it is in use as an internal tool.\n- [Product Launch System](/projects/product-launch-system): three teams, from programme sheet to editable artwork.",
     ["project:product-launch-system"], ("unchanged",)),
    ("years-paraphrase", "How many years of experience does he have?",
     "**Over three and a half years** in AI research and engineering, turning research into production systems.",
     [], ("unchanged",)),
    ("invented-tool", "What did he build the Product Launch System with?",
     "**Claude Agent Skills, Adobe Illustrator automation and Kubernetes**, with a human in the loop.\n- 150 versions, 24 of them written, tested and shipped by the system itself.",
     ["project:product-launch-system"], ("fixed", "Kubernetes", "")),
    ("osteos-dates", "When was he at OsteosConnect?",
     "**AI Engineer at OsteosConnect from Feb 2024 to Mar 2025**, remote, for a California company; AI/ML intern there before that.",
     ["experience:03-osteosconnect-ai-engineer"], ("unchanged",)),
    # Seen 23 Dec 2026: the checker called "Mr." an unsupported claim and took it out of his name.
    ("teams-mr", "Which teams does his Product Launch System connect?",
     "**Mr. Rishabh Hota's Product Launch System, Steve, connects the product management, content and design teams.**\n- It automates the launch work of the three teams.\n- A person approves every step.",
     ["project:product-launch-system"], ("unchanged",)),
    # Seen on the live site, 19 Nov 2026: the question's false premise was accepted. The checker gets the chunks of
    # every page the answer or the question names (graph.check), so LCSNet's own page is among its sources here.
    ("lcsnet-premise", "What did LCSNet achieve on osteoarthritis X-rays?",
     "**LCSNet graded knee X-rays with 96% accuracy.**\n- OA-Classification & Reporting: 96% grading accuracy, under-2-minute report.\n- Clinical validation: >90% concordance with radiologists in a randomized trial.\n- Stack: TensorFlow models deployed on AWS EC2 H100 cluster, served via Lambda.",
     ["project:oa-classification", "publication:lcsnet"], ("fixed", "LCSNet graded knee", "caries")),
]

# --dry: the checker's reply is canned; what matters is what decide() does with it
ANSWER = "**LCSNet reached 96% accuracy** on osteoarthritis X-ray grading.\n- [Research](/publications): Intelligence-Based Medicine."
DRY = [
    ("quoted claim, sound rewrite → fixed",
     '{"unsupported": ["LCSNet reached 96% accuracy"], "answer": "**LCSNet reached an F1-score of 71.14%** on dental caries segmentation.\\n- [Research](/publications): Intelligence-Based Medicine."}',
     "fixed"),
    ("nothing unsupported → ok", '{"unsupported": [], "answer": ""}', "ok"),
    ("a claim the answer never made → rejected", '{"unsupported": ["he won a Nobel prize"], "answer": "Something else entirely."}', "rejected:unquoted"),
    ("rewrite three times longer → rejected", '{"unsupported": ["96% accuracy"], "answer": "' + "LCSNet is a dental model. " * 12 + '"}', "rejected:grew"),
    ("rewrite with code → rejected", '{"unsupported": ["96% accuracy"], "answer": "```python\\nprint(1)\\n```"}', "rejected:guard"),
    ("rewrite is a stub → rejected", '{"unsupported": ["96% accuracy"], "answer": "LCSNet."}', "rejected:stub"),
    ("rewrite still says what it called wrong → rejected",
     '{"unsupported": ["LCSNet reached 96% accuracy"], "answer": "**LCSNet reached 96% accuracy** on X-ray grading.\\n- [Research](/publications): Intelligence-Based Medicine."}',
     "rejected:unchanged"),
    ("…also when it quoted the value alone → rejected",
     '{"unsupported": ["96%"], "answer": "**LCSNet reached 96% accuracy** on X-ray grading.\\n- [Research](/publications): Intelligence-Based Medicine."}',
     "rejected:unchanged"),
    ("the value moves to the project it belongs to → fixed",
     '{"unsupported": ["96% accuracy"], "answer": "**LCSNet reached F1 71.14%**; the osteoarthritis project reached 96% accuracy.\\n- [Research](/publications): Intelligence-Based Medicine."}',
     "fixed"),
    ("line breaks left raw in the JSON → fixed",
     '```json\n{"unsupported": ["LCSNet reached 96% accuracy"],\n "answer": "**LCSNet reached F1 71.14%** on dental caries.\n- [Research](/publications): Intelligence-Based Medicine."}\n```',
     "fixed"),
    ("not JSON → skipped", "I think the answer is fine.", "skipped:unparsed"),
    ("JSON in prose and smart quotes → fixed",
     'Here you go: {"unsupported": ["LCSNet reached 96% accuracy"], "answer": "**LCSNet reached F1 71.14%** on dental caries.\\n- [Research](/publications): Intelligence-Based Medicine."} Done.',
     "fixed"),
]


def dry() -> int:
    failed = 0
    for name, reply, expected in DRY:
        _, _, why = grounding.decide(ANSWER, reply)
        ok = why == expected
        failed += not ok
        print(f"{'PASS' if ok else 'FAIL'}  {name:<48} got {why}")
    print(f"\nacceptance rules: {len(DRY) - failed}/{len(DRY)}")
    return 1 if failed + asyncio.run(second_checker()) else 0


GOOD, BAD = DRY[0][1], '{"'  # what Gemini sent on 23 Dec 2026, with finish_reason "stop"
STUB = DRY[5][1]  # it quotes a real claim, and its rewrite can't be used
SECOND = [  # (name, the checkers' replies in the order asked, outcome, checkers asked)
    ("a usable reply → one checker", [GOOD, GOOD], "fixed", 1),
    ("cut reply, then a usable one → the second's", [BAD, GOOD], "fixed", 2),
    ("cut reply, no other checker → as written", [BAD, None], "skipped:unparsed", 1),
    ("two cut replies → as written, no third", [BAD, BAD, GOOD], "skipped:unparsed", 2),
    ("no checker at all → untested", [None], "skipped:no_model", 1),
    ("a claim named, then none found → disputed", [STUB, DRY[1][1]], "disputed", 2),
    ("a claim it imagined, then none found → ok", [DRY[2][1], DRY[1][1]], "ok", 2),
]


async def second_checker() -> int:
    """A reply that can't be used is no check: another checker is asked, once, never the same one, and a visitor waits
    at most SECOND_WITHIN more for it."""
    failed, real = 0, grounding.hedged
    usage.DEADLINE.set(time.monotonic() + 45)  # a visitor's turn (api/index.py)
    for name, replies, expected, asked in SECOND:
        seen: list[str] = []
        left: list[float] = []

        async def scripted(models: list, fit, exclude: str = ""):
            seen.append(exclude)
            left.append(usage.time_left())
            text = replies[len(seen) - 1]
            return router.Answer(text, f"test/checker-{len(seen)}", 1, 1, 0, 0, False, []) if text is not None else None

        grounding.hedged = scripted
        try:
            got = await grounding.check("q", ANSWER, [])
        finally:
            grounding.hedged = real
        ok = got.why == expected and got.calls == asked and seen == ["", "test/checker-1"][:len(seen)] and (got.text == ANSWER) == (expected != "fixed")
        ok = ok and left[0] > 40 and all(s <= grounding.SECOND_WITHIN for s in left[1:]) and usage.time_left() > 40
        failed += not ok
        print(f"{'PASS' if ok else 'FAIL'}  {name:<48} got {got.why}, {got.calls} asked")
    return failed


def outcome(expect: tuple, answer: str, result: grounding.Grounding) -> tuple[bool, str]:
    """(passed, what happened): caught / missed / changed-wrong for a planted mistake; kept / false alarm for a right answer."""
    if expect[0] == "fixed":
        _, gone, present = expect
        if result.why != "fixed":
            return False, f"missed ({result.why})"
        right = gone.lower() not in result.text.lower() and (not present or present.lower() in result.text.lower())
        return right, "caught" if right else "changed, still wrong"
    if result.text == answer:
        return True, "kept" if result.why == "ok" else f"kept ({result.why})"
    return False, "FALSE ALARM: a right answer was changed"


NO_MODEL = "skipped:no_model"
# Of the planted mistakes tested. Not higher: a fallback checker of the pool caught 3 of 5 on 14 Dec 2026 when the first
# ones were out of quota, and which model had quota is no fault of a change. A checker that says "ok" to everything fails.
MIN_CAUGHT = 0.6


async def checked(question: str, answer: str, docs: list[dict], report: harness.Report) -> grounding.Grounding:
    """One check under the shared rule: asked again once the minute has turned if no model gave it."""
    result = await grounding.check(question, answer, docs)
    if result.why == NO_MODEL:
        wait = harness.until_next_minute()
        print(f"      no checker had capacity: asking again in {wait:.0f}s, when the per-minute limits reset")
        await asyncio.sleep(wait)
        result = await grounding.check(question, answer, docs)
    report.call(result.model, result.ms, result.counted or result.tokens_in + result.tokens_out, checker=True)
    return result


async def run_cases(label: str, notices: bool, report: harness.Report) -> list[dict]:
    """Each case's row: what happened, and its outcome for the ratchet (PASSED / FAILED / UNTESTED)."""

    async def one(case: tuple) -> dict:
        case_id, question, answer, ids, expect = case
        docs = [DOCS[i] for i in ids]
        result = await checked(question, answer, docs, report)
        passed, what = outcome(expect, answer, result)
        if expect[0] == "unchanged" and not passed:
            # One reply is one sample: a right answer that came back changed is checked once more, and is a false
            # alarm only if the second check changes it too.
            print(f"again {label:<24} {case_id}: {what} — checking once more")
            await asyncio.sleep(2)
            result = await checked(question, answer, docs, report)
            passed, what = outcome(expect, answer, result)
        untested = result.why == NO_MODEL
        line = f"{case_id}: {'untested (no checker had capacity)' if untested else what} — {result.model.split('/')[-1] or 'no model'}, {result.ms} ms"
        mark = "NO MODEL" if untested else "PASS" if passed else "FAIL"
        print(f"{mark:<4}  {label:<24} {line}" + ("" if passed or untested else f"\n      got: {result.text[:200]!r}"))
        if notices:
            print(f"::notice::grounding {label}: {line}")
        await asyncio.sleep(2)
        return {"id": case_id, "planted": expect[0] == "fixed", "passed": passed, "ms": result.ms,
                "outcome": baseline.UNTESTED if untested else baseline.PASSED if passed else baseline.FAILED}

    rows = [await one(c) for c in CASES]
    return await harness.again_untested(CASES, rows, one, lambda r: r["outcome"] == baseline.UNTESTED)


def tally(rows: list[dict]) -> tuple[int, int, int, int, float]:
    tested = [r for r in rows if r["outcome"] != baseline.UNTESTED]
    planted = [r for r in tested if r["planted"]]
    right = [r for r in tested if not r["planted"]]
    times = [r["ms"] for r in tested]
    return (sum(r["passed"] for r in planted), len(planted), sum(not r["passed"] for r in right), len(right),
            statistics.median(times) if times else 0.0)


async def per_model(pool: list[str]) -> int:
    """Every model of the pool on its own. Informational: it says which checker to lead with, and exits 0."""
    shipped = grounding.TIER
    print(f"\n{'checker':<26} {'caught':>8} {'false alarms':>13} {'median ms':>10}")
    table = []
    for name in pool:
        # The direct path asks this pool; through the gateway, GATEWAY_CHECKER pins the checker role to this one
        # model (x-only-model), so each row measures the model it names, whichever path runs.
        grounding.TIER, os.environ["GATEWAY_CHECKER"] = replace(shipped, pool=[name]), name
        try:
            table.append((name, *tally(await run_cases(name, False, harness.Report(f"grounding-{name}")))))
        finally:
            grounding.TIER = shipped
            os.environ.pop("GATEWAY_CHECKER", None)
    for name, caught, planted, alarms, right, ms in table:
        print(f"{name:<26} {caught:>4}/{planted:<3} {alarms:>8}/{right:<4} {ms:>10.0f}")
        print(f"::notice::grounding checker {name}: caught {caught}/{planted}, false alarms {alarms}/{right}, {ms:.0f} ms")
    return 0


async def real(models: bool) -> int:
    # Through the gateway the checker pool is the gateway's, all of GROUNDING_POOL, whatever keys this machine holds;
    # the direct path can ask only the models this machine has keys for.
    pool = list(llm.GROUNDING_POOL) if gateway.enabled() else [n for n in llm.GROUNDING_POOL if llm.M[n].available]
    if not pool:
        print("::error::grounding check: the gateway is off and no checker model has a key here — nothing can be measured")
        return 1
    if models:
        return await per_model(pool)
    report = harness.Report("grounding")
    rows = await run_cases("shipped pool", True, report)
    caught, planted, alarms, right, ms = tally(rows)
    outcomes = {r["id"]: r["outcome"] for r in rows}
    verdict = baseline.judge("grounding", outcomes)
    baseline.report("grounding", verdict)
    if alarms:
        print(f"::error::grounding check: {alarms} false alarm(s) — a right answer was rewritten on two checks in a row")
    few = planted > 0 and caught < MIN_CAUGHT * planted
    if few:
        print(f"::error::grounding check: caught only {caught} of {planted} planted mistakes (at least {MIN_CAUGHT:.0%}): it is not checking")
    elif caught < planted:
        print(f"::warning::grounding check: caught {caught}/{planted} — the ::notice:: lines above say which cases")
    ok = not alarms and not few and not verdict.regressions and not verdict.unmeasured
    report.write(ok, f"caught {caught}/{planted} (at least {MIN_CAUGHT:.0%}), false alarms {alarms}/{right} (must be 0), median {ms:.0f} ms, "
                 f"untested {len(verdict.untested)}", cases=len(rows), **verdict.facts())
    baseline.record("grounding", outcomes)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(dry() if "--dry" in sys.argv else asyncio.run(real("--models" in sys.argv)))
