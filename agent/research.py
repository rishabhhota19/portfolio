"""The agent's tools for reading his site (loop.py), and the passages a turn read.

    search_site(query)  the best passages of his site for one topic: the 8 best by meaning and by words, then
                        the second vote keeps 4 (rag.py)
    open_page(path)     one of his pages in full, by its path from PAGES; with an #anchor, that item of the page in full

What to search, how often and when to stop is the writer model's call, within the loop's budgets. (A planner model
and a rules plan that split a job description into points ran here until the loop replaced them, 27 Nov 2026.)
"""

from langchain_core.tools import tool

from .pages import PATHS, page_of
from .rag import load as load_index, rerank, search


@tool
async def search_site(query: str) -> list[dict]:
    """Search Rishabh's site for one topic (a skill, a tool, a result, a role). Returns the best passages with ids."""
    docs, _ = await search(query)  # the 8 best, then the second vote keeps 4
    docs, _ = await rerank(query, docs, top_n=4)
    return docs


@tool
def open_page(path: str) -> list[dict]:
    """Read one of his pages in full, by its path from PAGES (e.g. /projects/product-launch-system)."""
    clean, _, anchor = path.strip().partition("#")
    clean = clean.rstrip("/") or "/"
    if clean not in PATHS:
        return []
    chunks, _ = load_index()
    page = [c for c in chunks if c["url"].rstrip("/") == clean]
    if anchor and (item := [c for c in page if page_of(c)[1] == f"{clean}#{anchor}"]):
        return item  # one role, paper or service of a section page
    return sorted(page, key=lambda c: not c["id"].startswith("page:"))  # a section's own list first, then its items


TOOLS = [search_site, open_page]  # what the writer can call; the page and the booking card are its reply's first line


def chunks_of(doc_ids: list[str], each: int = 2) -> list[dict]:
    """The first `each` chunks of these documents (a page's id, without the #n), in the documents' order."""
    chunks, _ = load_index()
    found: dict[str, list[dict]] = {i: [] for i in doc_ids}
    for c in chunks:
        doc = c["id"].split("#")[0]
        if doc in found and len(found[doc]) < each:
            found[doc].append(c)
    return [c for i in doc_ids for c in found[i]]


def evidence(state: dict, limit: int) -> list[dict]:
    """The passages the writer read this turn, in the order it read them (the pre-read first, then each search and
    page), at most `limit`: what the grounding check holds the answer to, and what the evals check retrieval on."""
    return list(state.get("docs") or [])[:limit]
