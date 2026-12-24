"""Retrieval (the "R" in RAG): hybrid search.

    question ─► vectors (meaning: embeddings.py), the 10 closest chunks ─┐
             └► BM25 (words: bm25.py), the 10 best matches ──────────────┴► Reciprocal Rank Fusion ─► the best 8
                                                 ─► the cross-encoder's vote (reranker.py) ─► the writer's 4 passages

The chunks (agent/data/chunks.json) and their vectors (agent/data/embeddings/index.npy) are built by
`python -m agent.build_index`; BM25's table is made from the chunks when they load. How a question gets embedded (and
what happens if it can't be) is in embeddings.py.

Why both: they fail on different questions. Measured 24 Dec 2026 on the 137 held-out questions of evals/retrieval.json:
the whole answer is in the writer's 4 passages for 125 of them, against 108 with the vectors and the vote alone (20 won,
3 lost). BM25 brings exact names, misspellings and whole sections; a question that avoids the site's own words is still
the vectors' (17 of 23 such, against 19 before). An earlier fusion was switched off on 19 Nov 2026, on 24 questions the
vectors already ranked perfectly: a test it could tie but never win.

Each stage fails on its own. No embedding: BM25's order stands. BM25 finds or does nothing: the vectors' order stands.
No cross-encoder: the fused order stands. How close the question is to the site (the scope check's number) is always
the vectors' and never BM25's.

The vector search is exact cosine similarity in NumPy: one matrix product over the site's chunks. It was a FAISS
flat index (IndexFlatIP), which computes the same thing; evals/index_eval.py checks, on every eval question, that
the two return the same chunks in the same order. FAISS is 66 MB installed, and with it the function was over the
size at which Vercel stopped bundling packages and installed them on every cold start instead (15 Nov 2026).
"""

import json
from functools import lru_cache

import numpy as np

from . import embeddings, reranker
from .bm25 import BM25
from .config import DATA_DIR

CANDIDATES = 10  # how many chunks each search puts forward: 8 to 12 measured the same, 16 and more worse


@lru_cache
def load() -> tuple[list[dict], BM25]:
    """Loads the chunks once per server instance, and builds the BM25 table in memory."""
    chunks = json.loads((DATA_DIR / "chunks.json").read_text(encoding="utf-8"))
    texts = [c["text"].partition("\n")[2] for c in chunks]  # a chunk's first line is its title (build_index.py)
    return chunks, BM25([texts, [c["title"] for c in chunks], [" ".join(c["keywords"]) for c in chunks]])


@lru_cache
def index() -> np.ndarray:
    """The chunks' unit vectors, one row each, loaded once (inner product on unit vectors = cosine similarity)."""
    return np.load(embeddings.INDEX)


def nearest(vector: np.ndarray, k: int) -> tuple[list[int], list[float]]:
    """The k chunks closest in meaning to this unit vector, best first, and how close each is."""
    scores = index() @ vector.astype("float32").reshape(-1)
    top = np.argsort(-scores, kind="stable")[:k]
    return [int(i) for i in top], [float(scores[i]) for i in top]


def reciprocal_rank_fusion(rankings: list[list[int]], k: int = 60, weights: tuple[float, ...] | None = None) -> list[int]:
    """Merges ranked lists: each item scores sum(weight / (k + rank)). Items ranked high in both lists win; a weight
    says how much one list's opinion counts (the vectors and BM25 count the same; the second vote gives the fused order
    2 and the cross-encoder 1). A tie goes to the earlier list."""
    scores: dict[int, float] = {}
    for n, ranking in enumerate(rankings):
        weight = weights[n] if weights else 1.0
        for rank, item in enumerate(ranking):
            scores[item] = scores.get(item, 0) + weight / (k + rank + 1)
    return sorted(scores, key=scores.get, reverse=True)


def matches(query: str, k: int) -> list[int]:
    """BM25's k best chunks for these words. A query it cannot read costs that query its keyword half, nothing more."""
    try:
        return load()[1].best(query, k)
    except Exception as err:
        print(f"[bm25] failed on one question ({type(err).__name__}); the vectors' order stands for it")
        return []


async def search(query: str, vector: np.ndarray | None = None, k: int = 8) -> tuple[list[dict], float]:
    """The first stage: the k best chunks by the vectors' and BM25's orders fused, best first, and how close in meaning
    the closest chunk is (cosine 0–1; the scope check uses it, so it is the vectors' number alone). Pass `vector` if the
    question is already embedded. When it cannot be embedded at all (every route in embeddings.py down), BM25 answers
    alone, with closeness 0."""
    chunks, _ = load()
    if vector is None:
        _, vectors = await embeddings.embed([query])
        vector = None if vectors is None else vectors[0]
    each = max(k, CANDIDATES)
    close, closeness = nearest(vector, each) if vector is not None else ([], [])
    fused = reciprocal_rank_fusion([close, matches(query, each)])
    return [chunks[i] for i in fused[:k]], (closeness[0] if closeness else 0.0)


async def rerank(query: str, docs: list[dict], top_n: int = 6) -> tuple[list[dict], str]:
    """The second vote: the cross-encoder's order of these chunks (reranker.py) fused with the first stage's, the first
    stage counting double: it settles near-ties and cannot overrule a clear first stage. Returns the top_n chunks and
    whose order it is: "voted", or "first-stage" when the model cannot run."""
    second = await reranker.order(query, [d["text"] for d in docs])
    if second is None:
        return docs[:top_n], "first-stage"
    fused = reciprocal_rank_fusion([list(range(len(docs))), second], weights=(2, 1))
    return [docs[i] for i in fused[:top_n]], "voted"
