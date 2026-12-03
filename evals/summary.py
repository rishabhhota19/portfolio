"""The run summary: what each eval measured, on what, in one table on the run page. Reads no model and no network.

    python -m evals.summary [dir]       # the Report files in dir (default $EVALS_OUT), as Markdown

Each eval that asks the agent writes a Report (evals/harness.py) to $EVALS_OUT/<suite>.json: green or red, its own
line, the cases left untested, regressions and first failures (evals/baseline.py), the models that answered and
checked, gateway or direct, the judge, and time and tokens per answered turn. CI appends this script's output to
$GITHUB_STEP_SUMMARY in a step that runs whatever happened before it, so a red run says on its front page which eval
failed, why, and what it ran on, without a sign-in and without opening the logs. Prints to stdout; when
GITHUB_STEP_SUMMARY is set it appends there too.
"""

import json
import os
import sys
from pathlib import Path



def _models(counts: dict, top: int = 3) -> str:
    if not counts:
        return "—"
    shown = sorted(counts.items(), key=lambda kv: -kv[1])[:top]
    rest = len(counts) - len(shown)
    return ", ".join(f"{name.split('/')[-1]} {n}" for name, n in shown) + (f" +{rest} more" if rest > 0 else "")


def _cell(text: object) -> str:
    return str(text).replace("|", "\\|").replace("\n", " ")


def table(reports: list[dict]) -> list[str]:
    lines = ["| eval | result | what it measured | models | checkers | path | judge | per turn |",
             "|---|---|---|---|---|---|---|---|"]
    for r in reports:
        per_turn = (f"{r.get('ms_p50', 0)} ms p50, {r.get('ms_p90', 0)} ms p90, {r.get('tokens_p50', 0)} tokens p50"
                    if r.get("turns") else "—")
        lines.append("| " + " | ".join(_cell(x) for x in (
            r.get("suite", "?"), "pass" if r.get("ok") else "**FAIL**", r.get("line", ""), _models(r.get("models") or {}),
            _models(r.get("checkers") or {}), _models(r.get("paths") or {}), _models(r.get("judge") or {}), per_turn)) + " |")
    return lines


def details(reports: list[dict]) -> list[str]:
    """What the ratchet and the no-capacity rule said, per eval: only where there is something to say."""
    lines = []
    for r in reports:
        said = []
        if r.get("regressions"):
            said.append(f"- regressions (passed before, failed on this run and the last): {', '.join(map(str, r['regressions']))}")
        if r.get("first_strikes"):
            said.append(f"- failed for the first time: {', '.join(map(str, r['first_strikes']))}")
        if r.get("untested"):
            said.append(f"- untested, no model had capacity{' (too many: not measured)' if r.get('unmeasured') else ''}: "
                        f"{', '.join(str(c)[:60] for c in r['untested'])}")
        if r.get("quarantined"):
            said.append(f"- quarantined (out of the ratchet): {', '.join(str(c)[:60] for c in r['quarantined'])}")
        if r.get("failing"):
            said.append(f"- failing: {', '.join(map(str, r['failing']))}")
        if said:
            lines += ["", f"**{_cell(r.get('suite', '?'))}**", *said]
    return lines


def render(folder: Path) -> str:
    files = sorted(folder.glob("*.json")) if folder.is_dir() else []
    reports = []
    for f in files:
        try:
            reports.append(json.loads(f.read_text(encoding="utf-8")))
        except ValueError:
            reports.append({"suite": f.stem, "ok": False, "line": "its report file is not JSON"})
    out = ["## Agent evals", ""]
    if not reports:
        return "\n".join([*out, f"No eval wrote a report (looked in {folder}): the run stopped before the model evals."]) + "\n"
    red = [r.get("suite", "?") for r in reports if not r.get("ok")]
    out.append(f"{len(reports) - len(red)} of {len(reports)} green" + (f"; failing: {', '.join(red)}" if red else "") + ".")
    settings = {json.dumps(r["setting"], sort_keys=True) for r in reports if r.get("setting")}
    for setting in sorted(settings):  # one line, unless the evals ran differently (a step without the gateway)
        out += ["", "Ran with " + "; ".join(f"{k}: {v}" for k, v in json.loads(setting).items()) + "."]
    out += ["", *table(reports), *details(reports)]
    return "\n".join(out) + "\n"


def main(argv: list[str]) -> int:
    folder = Path(argv[0] if argv else os.environ.get("EVALS_OUT") or "evals-out")
    text = render(folder)
    print(text, end="")
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as f:
            f.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
