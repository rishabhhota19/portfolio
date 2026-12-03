"""The site's pages: the only places Dumbledore links to or takes a visitor (built from knowledge.json).

Where a visitor goes is the agent's own call: its reply's hidden first line names a page from PAGES (prompts.py), and
shown_page() turns that into the page move only if the page exists here, so no one can be talked into a strange URL.
Two kinds of action are decided by rules, with no LLM call:
  - move: a command about where the visitor already is ("go back", "next", "scroll down", "leave the 3D page") → the
    chat does it on the page it's on; on the 3D page, the page hosting the chat does it, with chambers for pages.
  - links: after an answer, up to two "take me there" buttons for the pages it was about.

Nothing here lists pages by hand, so it grows with the site: sections come from content/site.json (the same list the
header nav and the sitemap use), and every project, paper, role and post from content/. A new section with a "kind"
brings its content pages along. evals/navigation_eval.py fails CI if a route in app/ isn't a section.
"""

import re

from .config import KNOWLEDGE, SITE

SECTIONS = {s["path"]: s["label"] for s in SITE["sections"]}  # path → label (content/site.json)
KIND_OF_SECTION = {s["path"]: s["kind"] for s in SITE["sections"] if s.get("kind")}  # whose pages live under it

# The parts of the Experience page that have no page of their own. The 2D page renders each under this id, and the 3D
# site flies to the chamber of the same name, so an answer about his education lands on his education, not his roles.
PARTS = {
    "/experience#education": "Education",
    "/experience#skills": "Skills",
    "/experience#certifications": "Certifications",
    "/experience#achievements": "Achievements",
    "/experience#softskills": "Soft skills",
}
PART_OF_DOC = {"profile:skills": "/experience#skills", "profile:education": "/experience#education"}  # where a profile doc lives


def _label(title: str) -> str:
    """'LCSNet: Lightweight Caries …' → 'LCSNet'; 'TurboTrade — Zerodha …' → 'TurboTrade'; drops '(Mar 2026 – …)'."""
    return re.split(r":| — | \(", title)[0].strip()


def _pages() -> list[dict]:
    """Every specific page an answer can be about. Items that share their section's page (papers, roles) get an
    #anchor (their list item's id); items with a page of their own (projects, posts) don't."""
    pages = []
    for d in KNOWLEDGE["docs"]:
        if d["kind"] not in KIND_OF_SECTION.values():
            continue
        slug = d["id"].split(":", 1)[1]
        anchor = f"#{slug}" if d["url"] in SECTIONS else ""
        label = _label(d["title"])
        summary = d.get("summary", "")
        if len(summary) > 90:
            summary = summary[:90].rsplit(" ", 1)[0].rstrip(",;—– ") + "…"
        paper = re.search(r"Link: (https?://\S+)", d["text"])  # a publication's own page (journal, IEEE, Springer)
        pages.append({"id": d["id"], "kind": d["kind"], "path": d["url"] + anchor, "label": label, "summary": summary,
                      "paper": paper[1] if paper else "", "names": {label.lower()}})
    return pages


PAGES = _pages()
PATHS = set(SECTIONS) | {p["path"].split("#")[0] for p in PAGES}  # every page that exists (for the output guard)
_BY_ID = {p["id"]: p for p in PAGES}


def page_of(chunk: dict) -> tuple[str, str]:
    """(label, path) of the page a search passage comes from: its item's own page or anchor, else its section."""
    doc = chunk["id"].split("#")[0]
    if page := _BY_ID.get(doc):
        return page["label"], page["path"]
    if part := PART_OF_DOC.get(doc):
        return PARTS[part], part
    return SECTIONS.get(chunk["url"], _label(chunk["title"])), chunk["url"]


def _mentions(text: str, phrase: str) -> bool:
    return re.search(rf"(?<![a-z0-9]){re.escape(phrase)}(?![a-z0-9])", text) is not None


# Commands about where the visitor already is. The whole message has to be the command ("what's next for him?" isn't).
_TO = r"(?:go |scroll |jump |move |head |take me |bring me |get me |back |up |down )*(?:to )?(?:the )?"
MOVES = {name: re.compile(pattern) for name, pattern in {
    "back": r"(?:go |take me |get me |bring me |head )?back(?: a page)?|(?:go |take me )?(?:to )?(?:the )?(?:last|previous) page",
    "next": r"(?:go |move |take me |show me |open |on )?(?:to )?(?:the )?next(?: page| section| chamber| room| one)?",
    "previous": r"(?:go |move |take me |show me |open )?(?:to )?(?:the )?(?:previous|prev)(?: section| chamber| room| one)?",
    "top": _TO + r"top(?: of (?:the|this) page)?",
    "bottom": _TO + r"(?:bottom(?: of (?:the|this) page)?|end of (?:the|this) page)",
    "down": r"scroll(?: down)?(?: a bit| more)?|(?:go|move) down(?: a bit| more)?|keep (?:going|scrolling)(?: down)?",
    "up": r"scroll up(?: a bit| more)?|(?:go|move) up(?: a bit| more)?",
    "written": r"(?:(?:go|take me|bring me|get me|switch|move|head)(?: back)?(?: to)? )?(?:the )?"
               r"(?:(?:normal|written|regular|plain|classic|2d|text|flat|simple) (?:site|page|version|website|portfolio)"
               r"|main (?:site|website|portfolio))|(?:leave|exit|quit|close|get out of)(?: the)? (?:3d|descent)(?: page| site| version)?",
}.items()}
MOVE_REPLY = {"back": "Going back.", "next": "On to the next one.", "previous": "Back one.", "top": "Up to the top.",
              "bottom": "Down to the bottom.", "down": "Scrolling down.", "up": "Scrolling up.",
              "written": "Taking you to the written site."}


def move(text: str) -> str | None:
    """Which move the message is, if it's one (see MOVES)."""
    t = " ".join(re.sub(r"[.,!?]+", " ", text.lower()).split())
    t = re.sub(r"\s+(?:please|pls|now)$", "", re.sub(r"^(?:please|pls|can you|could you|now|ok|okay)\s+", "", t))
    return next((name for name, pattern in MOVES.items() if pattern.fullmatch(t)), None)


KIND_ORDER = {"project": 0, "publication": 1, "blog": 2, "experience": 3}  # timeline entries are the weakest "go there"


def named_in(text: str) -> dict[str, str]:
    """Page id → the name the text uses for it, for every page the text names. Where one name contains another
    ("Sr. AI Researcher at Simplilearn" / "AI Researcher at Simplilearn"), only the longer counts."""
    low = text.lower()
    found = {p["id"]: n for p in PAGES for n in p["names"] if _mentions(low, n)}
    return {i: n for i, n in found.items() if not any(n != m and n in m for m in found.values())}


def links_for(answer: str, docs: list[dict], skip: set[str] = frozenset()) -> list[dict]:
    """Up to two "take me there" buttons, only for pages the answer names — any other page would be a guess (the
    retrieval's top hit can be off even when the answer is right). If one name contains another ("Sr. AI Researcher
    at Simplilearn" / "AI Researcher at Simplilearn"), the longer wins. Projects and papers come first, each kind in the
    order the answer names them: the first link is where Dumbledore goes by itself, so it has to be what the answer
    leads with. The page the visitor is already being taken to is skipped."""
    text = answer.lower()
    found = named_in(answer)
    named = [p for p in PAGES if p["id"] in found]
    evidence = {d["id"].split("#")[0] for d in docs}
    named.sort(key=lambda p: (KIND_ORDER.get(p["kind"], 9), text.find(found[p["id"]]), p["id"] not in evidence))
    out: list[dict] = []
    for p in named:
        base = p["path"].split("#")[0]
        if p["path"] in skip or base in skip:
            continue
        if all(p["path"] != o["path"] for o in out):
            out.append({"path": p["path"], "label": p["label"]})
    return out[:2]


# "SHOW: book": not a page but the booking card, opened in the chat under the answer (components/booking/BookingCard).
BOOK = {"type": "book", "path": "#book", "label": "Book a call"}


def shown_page(path: str) -> dict | None:
    """The agent's chosen page as an action, if it's a page we have (a wrong anchor still gets the right page), or the
    booking card when it chose "book"."""
    if path.lower() in ("book", "#book"):
        return dict(BOOK)
    if path in PARTS:
        return {"type": "navigate", "path": path, "label": PARTS[path], "focus": False}
    for candidate in (path, path.split("#")[0]):
        if candidate in SECTIONS and candidate not in ("/", "/3d"):
            return {"type": "navigate", "path": candidate, "label": SECTIONS[candidate], "focus": False}
        if page := next((p for p in PAGES if p["path"] == candidate), None):
            return {"type": "navigate", "path": candidate, "label": page["label"], "focus": False}
    return None


def site_map() -> str:
    """The page list in the system prompt, so answers link real pages: path and name only (~490 tokens). Every chunk in
    CONTEXT already names its page, so the summaries (another ~170 tokens on every call) aren't needed here."""
    lines = []
    for path, label in SECTIONS.items():
        if path == "/privacy":
            continue
        items = [p for p in PAGES if p["kind"] == KIND_OF_SECTION.get(path)]
        lines.append(f"{path} — {label}" + (f": the whole section, all {len(items)}; its items, {ORDER.get(KIND_OF_SECTION[path], 'in his order')}:" if items else ""))
        lines += [f"  {p['path']} — {p['label']}{' — [read the paper](' + p['paper'] + ')' if p['paper'] else ''}" for p in items]  # copied as a link
        if path == "/experience":
            lines += [f"  {part} — {label}" for part, label in PARTS.items()]
    return "\n".join(lines)


# The order content/ keeps each kind in (its "order" front matter, or the numbered file names), said in words so the
# model can pick one out of a section ("his best project" is the first project; "his current role" the first role).
ORDER = {"project": "in his own ranking, strongest first", "publication": "in his own ranking, strongest first",
         "experience": "newest first (the first is his current role)", "service": "in his own order"}
