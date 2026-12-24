"""The evals' ratchet: a case that passed before must keep passing, judged on evidence rather than on one sample.

evals/baseline.json (in git; written only by CI on main) keeps, per eval:
  passed    the cases that have passed on a recorded run: from then on they are held to it
  failing   the cases that failed on the last recorded run in which they were tested
and a quarantine: cases taken out of the ratchet by a reviewed commit, each with the date and the reason.

A case's outcome in one run is PASSED, FAILED (it failed when asked twice, each eval's "again" rule, or at once on
what must never happen: a leak, an invented number, forbidden content) or UNTESTED (no model had capacity, after the
shared rule in evals/harness.py).

A REGRESSION fails the run, whatever the percentages say: a case that passed before and has now failed on two runs
in a row (this one and the last recorded one). A case that fails for the first time is a FIRST STRIKE: shown on the
run page and counted against the eval's own stated bar (MAX_MISSES, facts at least 90%, at most one advocacy miss)
like any other failure, but on its own it does not fail the run. Why (audit H11): an answer is one sample of a free
model. With every case in the baseline, each eval demanded 100%: runs #112 and #117 failed on different single
cases, and for a week no run on main reached the later evals or committed data. Zero tolerance stays wherever an eval
states it: leaks, false refusals, guardrails.

An untested case is never counted as passed: its record is left as it was, it is listed on the run page, and an eval
in which more than UNTESTED_MAX of the cases went untested fails as not measured.

Recording: only a full run on main (EVALS_RECORD=1, set by .github/workflows/agent.yml) writes the file. It records
every tested outcome, green run or red, so the next run knows a first strike. The file changes only when a case's
state changes (its first pass, a first failure, a recovery), so most runs commit nothing. Nothing here calls a model.

Reviewed changes (a commit, never CI):
    python -m evals.baseline show [eval]
    python -m evals.baseline quarantine <eval> <case> <why>   # out of the ratchet; still run, reported and held to the eval's bars
    python -m evals.baseline release <eval> <case>
    python -m evals.baseline reset <eval>                     # after an architecture change: every case earns its place again

CI runs the model evals in parallel lanes (.github/workflows/agent.yml), each recording into its own copy of the file;
the last job folds them back into one:
    python -m evals.baseline merge --start <file the lanes began with> <lane copy>...
"""

import json
import os
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

PATH = Path(__file__).parent / "baseline.json"
PASSED, FAILED, UNTESTED = "passed", "failed", "untested"
UNTESTED_MAX = 0.2  # more than one case in five untested: the eval measured too little to call it green


def load() -> dict:
    raw = json.loads(PATH.read_text(encoding="utf-8")) if PATH.exists() else {}
    if raw.get("version") == 2:
        return raw
    # The first format ({eval: [cases that passed on a green run]}): each listed case has passed, none is failing.
    return {"version": 2, "evals": {name: {"passed": sorted(cases), "failing": []} for name, cases in raw.items()
                                    if isinstance(cases, list)}, "quarantine": {}}


def save(data: dict) -> None:
    PATH.write_text(json.dumps(data, indent=2, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")


def recording() -> bool:
    return os.environ.get("EVALS_RECORD") == "1"


@dataclass
class Verdict:
    """What the ratchet says about one run of one eval."""
    cases: int
    failed: list[str] = field(default_factory=list)
    regressions: list[str] = field(default_factory=list)  # passed before, failed now and on the last recorded run
    first_strikes: list[str] = field(default_factory=list)  # passed before, failed now for the first time
    untested: list[str] = field(default_factory=list)
    quarantined: list[str] = field(default_factory=list)  # in the case file and out of the ratchet

    @property
    def unmeasured(self) -> bool:
        return bool(self.cases) and len(self.untested) > UNTESTED_MAX * self.cases

    def facts(self) -> dict:
        return {"regressions": self.regressions, "first_strikes": self.first_strikes, "untested": self.untested,
                "quarantined": self.quarantined, "unmeasured": self.unmeasured}


def judge(name: str, outcomes: dict[str, str]) -> Verdict:
    """outcomes: case → PASSED / FAILED / UNTESTED for this run."""
    data = load()
    record = data["evals"].get(name, {"passed": [], "failing": []})
    passed, failing = set(record["passed"]), set(record["failing"])
    quarantined = set(data["quarantine"].get(name, {}))
    v = Verdict(cases=len(outcomes))
    for case, outcome in outcomes.items():
        if case in quarantined:
            v.quarantined.append(case)
        if outcome == UNTESTED:
            v.untested.append(case)
        elif outcome == FAILED:
            v.failed.append(case)
            if case in passed and case not in quarantined:
                (v.regressions if case in failing else v.first_strikes).append(case)
    return v


def report(name: str, v: Verdict) -> None:
    """The ratchet's part of the run page: errors for regressions, warnings for first strikes and untested cases."""
    short = lambda cases: " | ".join(c[:60] for c in cases)  # noqa: E731
    if v.regressions:
        print(f"::error::{name}: regression — passed before, failed on this run and the last: {short(v.regressions)}")
    if v.first_strikes:
        print(f"::warning::{name}: failed for the first time (a regression if it fails on the next run too): {short(v.first_strikes)}")
    if v.untested:
        level = "error" if v.unmeasured else "warning"
        print(f"::{level}::{name}: {len(v.untested)} of {v.cases} case(s) untested — no model had capacity, after waiting for "
              f"the minute and asking again at the end (at most {UNTESTED_MAX:.0%}): {short(v.untested)}")
    if v.quarantined:
        print(f"::notice::{name}: quarantined (out of the ratchet, see evals/baseline.json): {short(v.quarantined)}")


def record(name: str, outcomes: dict[str, str]) -> list[str]:
    """Writes this full run's outcomes into eval `name`'s record (CI on main only). Returns what changed, in words.
    Cases no longer in the eval's case file leave the record (a reworded case starts afresh)."""
    if not recording():
        return []
    data = load()
    before = data["evals"].get(name, {"passed": [], "failing": []})
    passed = {c for c in before["passed"] if c in outcomes} | {c for c, o in outcomes.items() if o == PASSED}
    failing = ({c for c in before["failing"] if c in outcomes and outcomes[c] == UNTESTED}
               | {c for c, o in outcomes.items() if o == FAILED})
    after = {"passed": sorted(passed), "failing": sorted(failing)}
    changes = [f"{len(passed - set(before['passed']))} newly passed",
               f"{len(failing - set(before['failing']))} newly failing",
               f"{len(set(before['failing']) - failing)} recovered or gone"]
    if after != before:
        data["evals"][name] = after
        save(data)
        print(f"baseline {name}: " + ", ".join(changes))
    return changes


def merge(copies: list[str], start: str = "") -> None:
    """Every lane starts from the same file (`start`) and records only the evals it ran: an eval's record that differs
    from that file is the lane's, so it goes into the file as main has it now. A record that changed on main meanwhile
    is a reviewed reset (CI's own runs wait for each other): it stands. Quarantine is never written by CI."""
    data = load()
    before = json.dumps(data, sort_keys=True)
    now = json.loads(before)["evals"]
    began = json.loads(Path(start).read_text(encoding="utf-8"))["evals"] if start else now
    for copy in copies:
        lane = json.loads(Path(copy).read_text(encoding="utf-8"))
        for name, rec in lane.get("evals", {}).items():
            if rec != began.get(name) and now.get(name) == began.get(name):
                data["evals"][name] = rec
    if json.dumps(data, sort_keys=True) != before:
        save(data)
        print(f"baseline: merged {len(copies)} lane(s)")


def main(argv: list[str]) -> int:
    command, *args = argv or ["show"]
    if command == "merge":
        start = args[1] if args[:1] == ["--start"] else ""
        merge(args[2:] if start else args, start)
        return 0
    data = load()
    if command == "show":
        for name, rec in sorted(data["evals"].items()):
            if args and name not in args:
                continue
            held = data["quarantine"].get(name, {})
            print(f"{name}: {len(rec['passed'])} held to passing, {len(rec['failing'])} failing on the last run, {len(held)} quarantined")
            for case in rec["failing"]:
                print(f"  failing      {case[:100]}")
            for case, why in held.items():
                print(f"  quarantined  {case[:70]}  ({why})")
        return 0
    if command == "quarantine" and len(args) == 3:
        name, case, why = args
        data["quarantine"].setdefault(name, {})[case] = f"{time.strftime('%Y-%m-%d')}: {why}"
    elif command == "release" and len(args) == 2:
        name, case = args
        data["quarantine"].get(name, {}).pop(case, None)
    elif command == "reset" and len(args) == 1:
        data["evals"][args[0]] = {"passed": [], "failing": []}
        print("Say why in the commit message: every case of this eval must pass on main again before it is held to it.")
    else:
        print(__doc__)
        return 2
    save(data)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
