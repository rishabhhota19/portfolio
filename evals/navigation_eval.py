"""Navigation evals: every page the agent can name exists and can be landed on, and only real moves are moves. Rules only.

    python -m evals.navigation_eval

Which page a visitor goes to is the agent's own call (its reply's hidden SHOW line, prompts.py), checked by
pages.shown_page; evals/showing_eval.py and evals/referent_eval.py measure how well it chooses. This eval checks what
that choice stands on, with no model:
  1. coverage — every route in app/ is a section in content/site.json (the list the nav, sitemap and agent share),
     every content page lives under its section, and pages that share one (papers, roles) render #anchors to land on;
  2. parts    — the parts of the Experience page the agent links to (pages.PARTS) are rendered there under that id;
  3. landing  — every section, page and part is in the agent's page list (pages.site_map), and each one it offers
     becomes a move to that very page through pages.shown_page (home and the 3D page, where the chat lives, never do);
  4. moves    — evals/navigation.json: commands about where the visitor already is ("go back", "scroll down") are
     that move (pages.move), and questions and "take me to …" requests are none.

Until 3 Dec 2026 part 4 also checked a keyword router (pages.navigation) that had been retired, so the eval stopped at
its import and CI ran nothing of it; and no check tied pages.PARTS to the page, so a renamed id would have sent "where
did he study?" to an anchor that is not there.
"""

import json
import re
import sys
from pathlib import Path

from agent.config import SITE
from agent.pages import KIND_OF_SECTION, PAGES, PARTS, SECTIONS, move, shown_page, site_map

ROOT = Path(__file__).parent.parent
EXPERIENCE = ROOT / "app" / "experience" / "page.tsx"


def coverage() -> list[str]:
    problems = []
    for page in sorted((ROOT / "app").rglob("page.tsx")):
        parts = page.parent.relative_to(ROOT / "app").parts
        if parts and parts[0] == "api":
            continue
        if any(p.startswith("[") for p in parts):  # app/projects/[slug] → the pages of the "/projects" section
            base = "/" + "/".join(parts[: next(i for i, p in enumerate(parts) if p.startswith("["))])
            if base not in KIND_OF_SECTION:
                problems.append(f"{base}/[…] has pages but no section with a \"kind\" in content/site.json")
            continue
        path = "/" + "/".join(parts)
        if path in SITE.get("private", []):
            continue  # e.g. /admin: deliberately not a section, so the agent never takes anyone there
        if path not in SECTIONS:
            problems.append(f"route {path} is missing from content/site.json \"sections\" (the agent can't take anyone there)")
    for p in PAGES:
        section = next((s for s, k in KIND_OF_SECTION.items() if k == p["kind"]), None)
        if not p["path"].startswith(section or "/"):
            problems.append(f"{p['path']} isn't under its section {section}")
    for section in {p["path"].split("#")[0] for p in PAGES if "#" in p["path"]}:
        source = ROOT / "app" / section.strip("/") / "page.tsx"
        if source.exists() and "id={" not in source.read_text(encoding="utf-8"):
            problems.append(f"{source.relative_to(ROOT)} lists items the agent links to by #anchor, but renders no id={{…}}")
    return problems


def parts() -> list[str]:
    """Each part in pages.PARTS is an `id: "<part>"` entry of the Experience page, and the page renders those entries
    with id={s.id}: the anchor the 2D page scrolls to and the 3D page's chamber of the same name."""
    source = EXPERIENCE.read_text(encoding="utf-8")
    problems = []
    if "id={s.id}" not in source:
        problems.append(f"{EXPERIENCE.relative_to(ROOT)} no longer renders its sections with id={{s.id}}: no part has an anchor")
    declared = set(re.findall(r'\bid:\s*"([^"]+)"', source))
    for path in PARTS:
        base, _, anchor = path.partition("#")
        if base != "/experience" or not anchor:
            problems.append(f"pages.PARTS has {path}: a part is an #anchor on /experience")
        elif anchor not in declared:
            problems.append(f"pages.PARTS links {path}, but {EXPERIENCE.relative_to(ROOT)} has no id: \"{anchor}\" section")
    return problems


def offered() -> list[str]:
    """The paths in the agent's page list (what the prompt tells it it may show)."""
    return [m[1] for m in re.finditer(r"^\s*(/\S*) — ", site_map(), re.M)]


# Pages the list offers for links in an answer that are never a move: the chat lives on home and on the 3D page
# (pages.shown_page leaves them out), and the privacy page is left out of the list.
NOT_MOVES = ("/", "/3d")


def landing() -> list[str]:
    problems = []
    paths = offered()
    for path in [*SECTIONS, *(p["path"] for p in PAGES), *PARTS]:
        if path != "/privacy" and path not in paths:
            problems.append(f"{path} is a page but the agent's page list (pages.site_map) doesn't offer it")
    for path in paths:
        if path in NOT_MOVES:
            if shown_page(path):
                problems.append(f"choosing {path} moves the visitor, but the chat lives there")
            continue
        action = shown_page(path)
        if not action or action["path"] != path:
            problems.append(f"the agent's page list offers {path}, but choosing it lands on {action and action['path']}")
    return problems


def moves() -> tuple[int, int]:
    cases = json.loads((Path(__file__).parent / "navigation.json").read_text(encoding="utf-8"))
    bad = 0
    for c in cases:
        got = move(c["q"])
        ok = got == c["move"]
        bad += not ok
        print(f"{'PASS' if ok else 'FAIL'}  {c['q']:<62} → {got}{'' if ok else '  (expected ' + str(c['move']) + ')'}")
    return len(cases) - bad, len(cases)


def main() -> int:
    failed = False
    for name, check in (("coverage", coverage), ("parts", parts), ("landing", landing)):
        problems = check()
        for line in problems:
            print(f"FAIL  {name}: {line}")
        failed |= bool(problems)
        print(f"{name}: {'OK' if not problems else f'{len(problems)} problems'}")
    print(f"({len(SECTIONS)} sections, {len(PAGES)} pages, {len(PARTS)} parts)\n")
    right, total = moves()
    print(f"\nmoves: {right}/{total} correct")
    return 1 if failed or right < total else 0


if __name__ == "__main__":
    sys.exit(main())
