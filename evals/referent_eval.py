"""Does Dumbledore take the visitor to what they asked about: ONE thing, or ALL of a kind?

    python -m evals.referent_eval                  # every case in evals/referent.json, 5 at a time (real LLM calls)
    python -m evals.referent_eval best-project     # only these ids

A question names a referent. One thing — a named item, or one picked out of a section ("his best project", "his
current role", "his first job", even "his best projects") — means that item's own page or tile: an object. All of a
kind ("his projects", "what papers has he written", "his work history") means the section. Two scores, kept apart so a
failure says which part went wrong:
  scope   did it go to an object when one was asked for, and to the section when all were (from the path's shape)
  target  is it the right object or section (each case's regex)
"via" says who decided: the keyword shortcut (route) or the model (its hidden SHOW line).
Each case is asked the way the chat endpoint asks it (evals/harness.py). A miss is asked once more, after the writer
that missed is back (evals/again.py), and counts only if it repeats. A case no model answered is asked again after the
minute turns and once more at the end; still unanswered, it is untested: listed, and left out of the scores.
Exit 1 when scope or target is below TARGET, or when more than baseline.UNTESTED_MAX of the cases got no model.
Cases run in parallel, so the whole eval takes a couple of minutes.
"""

import asyncio
import json
import os
import re
import sys
import time
from pathlib import Path

os.environ["ANSWER_BANK"] = "off"   # measure the decision itself, not stored answers

from langchain_core.messages import HumanMessage  # noqa: E402

from agent.pages import SECTIONS  # noqa: E402
from evals import again, baseline, harness  # noqa: E402
from evals.showing_eval import where_it_went  # noqa: E402

HERE = Path(__file__).parent
PARALLEL = 5
TARGET = 0.85


def scope_of(path: str) -> str:
    """'all' for a section, 'one' for an item (its own page or a #tile on a section), 'none' for stay / the card."""
    if path in SECTIONS:
        return "all"
    base, _, anchor = path.partition("#")
    return "one" if anchor or (base.count("/") >= 2 and base.split("/")[1]) else "none"


REPORT = harness.Report("referent")


async def asked(case: dict, started: float) -> dict:
    state = await harness.answered(lambda: harness.turn([HumanMessage(case["q"])]))
    REPORT.turn(state)
    went = where_it_went(state)
    row = {"id": case["id"], "want": case["scope"], "went": went, "scope": scope_of(went),
           "via": "route" if state.get("model") == "router" else state.get("model", "?").split("/")[-1][:24],
           "said": state.get("scope", ""), "s": round(time.perf_counter() - started), "model": state.get("model", ""),
           "tried": again.tried(state), "no_model": harness.no_model(state)}
    row["scope_ok"] = row["scope"] == case["scope"]
    row["target_ok"] = bool(re.search(case["path"], went))
    return row


async def run(case: dict, gate: asyncio.Semaphore) -> dict:
    async with gate:
        started = time.perf_counter()
        row = await asked(case, started)
        if not row["no_model"] and not (row["scope_ok"] and row["target_ok"]):
            # one reply is one sample: a miss is asked once more and counts only if it repeats
            await again.wait(row)
            row = await asked(case, started)
        return row


async def main() -> int:
    ids = [a for a in sys.argv[1:] if not a.startswith("--")]
    cases = [c for c in json.loads((HERE / "referent.json").read_text(encoding="utf-8")) if not ids or c["id"] in ids]
    gate = asyncio.Semaphore(PARALLEL)
    started = time.perf_counter()
    rows = list(await asyncio.gather(*(run(c, gate) for c in cases)))
    rows = await harness.again_untested(cases, rows, lambda c: run(c, asyncio.Semaphore(1)), lambda r: r["no_model"], PARALLEL)
    for r in rows:
        mark = "NO MODEL" if r["no_model"] else "ok  " if r["scope_ok"] and r["target_ok"] else "FAIL"
        print(f"{mark:<4}  {r['id']:<18} want {r['want']:<3}  went {r['scope']:<4} {r['went']:<44} via {r['via']:<24}"
              f"{(' said ' + r['said']) if r['said'] else ''}  {r['s']}s")
    untested = [r["id"] for r in rows if r["no_model"]]
    unmeasured = len(untested) > baseline.UNTESTED_MAX * len(rows)
    if untested:
        print(f"::{'error' if unmeasured else 'warning'}::referent: {len(untested)} of {len(rows)} untested — no model had "
              f"capacity (at most {baseline.UNTESTED_MAX:.0%}): {', '.join(untested)}")
    rows = [r for r in rows if not r["no_model"]]
    scope = sum(r["scope_ok"] for r in rows) / max(1, len(rows))
    target = sum(r["target_ok"] for r in rows) / max(1, len(rows))
    by_want = {w: f"{sum(r['scope_ok'] for r in rows if r['want'] == w)}/{sum(r['want'] == w for r in rows)}" for w in ("one", "all")}
    print(f"\nscope {scope:.0%} (one {by_want['one']}, all {by_want['all']})  target {target:.0%}  (target {TARGET:.0%})  "
          f"{len(rows)} cases in {time.perf_counter() - started:.0f}s")
    ok = scope >= TARGET and target >= TARGET and not unmeasured
    REPORT.write(ok, f"scope {scope:.0%}, target {target:.0%} (each at least {TARGET:.0%}), untested {len(untested)}",
                 cases=len(cases), untested=untested, unmeasured=unmeasured)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
