"""Does the second vote (agent/reranker.py) help or hurt? Retrieval only, no LLM calls, no keys:

    python -m evals.rerank_ab

For every question in questions.json with an expected page, at the depth the writer reads (2 / 4 / 6 chunks by the
question's level), compares the first stage alone (vectors and BM25 fused, rag.search) with the vote (rag.rerank):
  hit   is a chunk from the expected page among the chunks the writer reads? (the rule run_evals uses)
  MRR   1 / rank of the first chunk from that page in the 6 kept — rewards putting it first
and times the vote. Fails if the vote leaves the writer fewer hits than the first stage alone — the day the
cross-encoder starts overruling a clear first stage, CI says so — or if the keyword fallback (BM25, what answers when
nothing can embed the question) finds no page at all, or if a question of any length goes without the vote or one that
breaks the model takes the vote from the questions after it. MRR is reported, not enforced: the vote may swap two chunks the
writer reads anyway.

19 Nov 2026 (M1, 25 questions: 14 naming a page, 10 about a whole section, one LCSNet cross-check): first stage and vote
both 25/25 at the writer's depth; MRR@6 0.933 and 0.913 — the vote put the research-to-prototype service above the
publications page on "what papers has he published", both of which the writer reads; 37 ms a question; keyword
fallback 21/25.
24 Dec 2026 (27 questions), the vectors alone as the first stage → vectors and BM25 fused: 26/27 → 26/27 at the writer's
depth, before and after the vote; MRR@6 with the vote 0.870 → 0.864; keyword fallback 22/27 → 21/27. These questions are
too easy to tell the two apart: evals/retrieval_eval.py is the set that does.
"""

import asyncio
import json
import statistics
import sys
import time
from pathlib import Path

from agent import embeddings, llm, rag, reranker
from agent.difficulty import difficulty

HERE = Path(__file__).parent
MIN_HITS = 0.92  # of the questions, their page within the writer's depth (26 of 27 on 24 Dec 2026): a scrambled or old index fails here


def depth(question: str) -> int:
    return min(llm.TIERS[difficulty(question)].chunks, 6)


def rank_of(url: str, docs: list[dict]) -> int | None:
    return next((i + 1 for i, d in enumerate(docs) if d["url"] == url), None)


async def _no_embedding(texts: list[str]):
    return None, None


async def outlasts() -> list[str]:
    """The vote outlasts any one question: a pasted job description, and an input the model fails on."""
    docs, broken = rag.load()[0][:8], []
    for words in (300, 509, 510, 511, 700):
        if (await rag.rerank("engineer " * words, docs))[1] != "voted":
            broken.append(f"a question of {words} word pieces gets no vote")
    if (await rag.rerank("Has he used LangGraph?", docs))[1] != "voted":
        broken.append("no vote for the question after them")
    reranker._off, scores = False, reranker._scores

    def fails(question: str, texts: tuple[str, ...]):
        raise RuntimeError("scripted: this input breaks the model")

    reranker._scores = fails
    try:
        if (await rag.rerank("the bad one", docs))[1] != "first-stage":
            broken.append("a question the model fails on does not keep the first stage's order")
    finally:
        reranker._scores = scores
    if (await rag.rerank("Has he used LangGraph?", docs))[1] != "voted":
        broken.append("one bad input switched the vote off for the next question")
    return broken


async def main() -> int:
    cases = [c for c in json.loads((HERE / "questions.json").read_text(encoding="utf-8")) if "url" in c]
    rows, times = [], []
    for case in cases:
        question, n = case["q"], depth(case["q"])
        first, _ = await rag.search(question)  # the fused order, 8 chunks
        started = time.perf_counter()
        voted, how = await rag.rerank(question, first)
        times.append((time.perf_counter() - started) * 1000)
        if how != "voted":
            raise SystemExit("The second vote did not run: is agent/data/reranker/model_quantized.onnx there?")
        a, b = rank_of(case["url"], first[:6]), rank_of(case["url"], voted)
        rows.append((n, a, b))
        change = "" if a == b else ("  better" if (b or 9) < (a or 9) else "  worse")
        moved = "" if [d["id"] for d in first[:6]] == [d["id"] for d in voted] else "  (order changed)"
        print(f"{case['id']:<20} reads {n}  first={a or '-'}  vote={b or '-'}{change}{moved}")

    hits = lambda i: sum(1 for n, *r in rows if r[i] and r[i] <= n)  # noqa: E731
    mrr = lambda i: statistics.mean(1 / r[i] if r[i] else 0.0 for _, *r in rows)  # noqa: E731
    print(f"\nat the writer's depth: first stage {hits(0)}/{len(rows)}, vote {hits(1)}/{len(rows)}")
    print(f"MRR@6: first stage {mrr(0):.3f}, vote {mrr(1):.3f}; the vote took {statistics.median(times):.0f} ms a question (median)")

    embed, embeddings.embed = embeddings.embed, _no_embedding  # every embedding route down: keyword search answers
    try:
        fallback = 0
        for case in cases:
            found, _ = await rag.search(case["q"])
            fallback += bool(rank_of(case["url"], found[: depth(case["q"])]))
    finally:
        embeddings.embed = embed
    print(f"keyword fallback (BM25, nothing could embed the question): {fallback}/{len(rows)} at the writer's depth")

    broken = await outlasts()
    print("any one question: " + ("; ".join(broken) or "long ones get their vote, and one that breaks the model costs only its own"))
    if broken:
        print("::error::One question can take the second vote from others (agent/reranker.py, agent/wordpiece.py)")
        return 1
    if hits(1) < MIN_HITS * len(rows):
        print(f"::error::Search finds the right page for {hits(1)} of {len(rows)} questions at the writer's depth (at least {MIN_HITS:.0%}): "
              "is the index built from this content (agent/build_index.py)?")
        return 1
    if hits(1) < hits(0):
        print("::error::The second vote leaves the writer fewer right chunks than the first stage alone — re-measure before shipping it (agent/reranker.py)")
        return 1
    if not fallback:
        print("::error::The keyword fallback found no page at all")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
