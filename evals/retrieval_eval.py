"""Does hybrid search put the answer in front of the writer more often than the vectors did? No LLM calls, no keys:

    python -m evals.retrieval_eval          both parts, and the gate CI runs
    python -m evals.retrieval_eval --tune   the tuning part only, with every question it misses

evals/retrieval.json holds 251 questions written from the site's own text, of nine kinds: exact names and numbers,
paraphrases that avoid the site's words, whole sections, misspellings, several things at once, lines of a job
description, short follow-ups (searched with the message before them, as loop.gate does), the topic words the writer
types into search_site, and questions the site does not answer. A label is a document and a fact its text must hold,
never a chunk number, so it survives CI cutting the pages again. 40% of each kind is for tuning and 60% is held out, by
a hash made before anything was scored: tune on the first part only, and read the second once, for the result.

  hit@4     every part of the question is answered in the 4 passages the writer gets (the pre-read, or one search_site)
  hit@level the same at the 2 / 4 / 6 chunks the older evals count, by the question's level
  recall@8  how many parts of the question are answered in the 8 chunks the cross-encoder sees
  MRR       1 / rank of the first right chunk
  nDCG@8    how near the top the right chunks are, all of them

Each stage is scored on its own, so the result says what each one adds. The gate fails if the live path (rag.search,
then rag.rerank) answers fewer questions than the vectors with the vote, the search it replaced; if a stage that fails
takes the search with it; or if more than 5% of the labels match nothing on the site any more.
"""

import asyncio
import json
import math
import re
import statistics
import sys
import time
from pathlib import Path

from agent import embeddings, llm, rag, reranker
from agent.difficulty import difficulty

HERE = Path(__file__).parent
LIVE, BEFORE = "vectors + BM25, then the vote (live)", "vectors, then the vote (before)"
STALE = 0.05  # labels that may match no chunk after a content edit before the set needs a look


def holds(chunk: dict, need: dict) -> bool:
    """Does this chunk answer this part of the question: the right document, and the fact in its text?"""
    documents = need.get("doc", "").split("|")
    return any(chunk["id"].startswith(d) for d in documents) and bool(re.search(need.get("has", ""), re.sub(r"\s+", " ", chunk["text"]), re.I))


def score(order: list[int], needs: list[set[int]], level: int) -> dict[str, float]:
    met = lambda k: [bool(right & set(order[:k])) for right in needs]  # noqa: E731
    right = set().union(*needs)
    ranks = [n for n, i in enumerate(order[:8], 1) if i in right]
    ideal = sum(1 / math.log2(n + 1) for n in range(1, min(8, len(right)) + 1))
    return {"hit@4": all(met(4)), "hit@level": all(met(level)), "recall@8": statistics.mean(met(8)),
            "MRR": 1 / ranks[0] if ranks else 0.0, "nDCG@8": sum(1 / math.log2(n + 1) for n in ranks) / ideal}


async def _no_embedding(texts: list[str]):
    return None, None


def _broken(*_):
    raise RuntimeError("scripted: this input breaks the stage")


async def orders(text: str) -> tuple[dict[str, list[int]], dict[str, float]]:
    """Each stage's order of the chunks for this text (positions, best first), and the milliseconds the two paths took."""
    chunks, _ = rag.load()
    at = {c["id"]: i for i, c in enumerate(chunks)}
    started = time.perf_counter()
    vector = embeddings._local((text,))[0]
    embedded = (time.perf_counter() - started) * 1000

    started = time.perf_counter()
    first, _ = await rag.search(text, vector)
    voted, how = await rag.rerank(text, first, top_n=8)
    live = (time.perf_counter() - started) * 1000
    started = time.perf_counter()
    close = [chunks[i] for i in rag.nearest(vector, 8)[0]]
    before, how_before = await rag.rerank(text, close, top_n=8)
    old = (time.perf_counter() - started) * 1000
    if how != "voted" or how_before != "voted":
        raise SystemExit("The cross-encoder did not run: is agent/data/reranker/model_quantized.onnx there?")
    decided = await reranker.order(text, [c["text"] for c in first])
    names = lambda docs: [at[d["id"]] for d in docs]  # noqa: E731
    return ({"vectors alone": rag.nearest(vector, 8)[0], "BM25 alone": rag.matches(text, 8), BEFORE: names(before), "vectors + BM25 fused, no cross-encoder": names(first),
             "vectors + BM25, the cross-encoder decides": names([first[i] for i in decided]), LIVE: names(voted)},
            {LIVE: embedded + live, BEFORE: embedded + old})


async def outlasts(asked: list[str]) -> list[str]:
    """Each stage can fail and the search still answers, and one bad input costs no later question its stage."""
    wrong, question = [], "Which hospital uses his X-ray model?"
    whole, closeness = await rag.search(question)
    vector = embeddings._local((question,))[0]
    if abs(closeness - rag.nearest(vector, 1)[1][0]) > 1e-6:
        wrong.append("the scope check's closeness is not the vectors' own")

    embed, embeddings.embed = embeddings.embed, _no_embedding
    try:
        found, closeness = await rag.search(question)
        if not found or closeness != 0.0:
            wrong.append("with no embedding, BM25 does not answer alone")
    finally:
        embeddings.embed = embed

    table = rag.load()[1]
    best, table.best = table.best, _broken
    try:
        found, _ = await rag.search(question, vector)
        if [d["id"] for d in found] != [rag.load()[0][i]["id"] for i in rag.nearest(vector, 8)[0]]:
            wrong.append("when BM25 fails, the vectors' order does not stand")
    finally:
        table.best = best

    scores, reranker._scores = reranker._scores, _broken
    try:
        kept, how = await rag.rerank(question, whole, top_n=4)
        if how != "first-stage" or kept != whole[:4]:
            wrong.append("when the cross-encoder fails, the fused order does not stand")
    finally:
        reranker._scores = scores

    for odd in ("", "   ", "?!…", "🙂🙂", "क्या वह काम के लिए उपलब्ध है?", "the of and", "x" * 5000, "\x00\n\t", *asked[:3]):
        found, _ = await rag.search(odd)
        if not found or (await rag.rerank(odd, found, top_n=4))[1] != "voted":
            wrong.append(f"{odd[:20]!r} is not searched or gets no vote")
    if [d["id"] for d in (await rag.search(question))[0]] != [d["id"] for d in whole]:
        wrong.append("a failure changed the search for the questions after it")
    return wrong


def sign_test(won: int, lost: int) -> float:
    """The chance of winning at least this many of the questions the two paths disagree on, if neither were better."""
    n = won + lost
    return sum(math.comb(n, i) for i in range(won, n + 1)) / 2**n if n else 1.0


async def main() -> int:
    tuning_only = "--tune" in sys.argv
    chunks, _ = rag.load()
    cases = [c for c in json.loads((HERE / "retrieval.json").read_text(encoding="utf-8")) if not (tuning_only and c["part"] == "held")]
    answerable, stale = [], []
    for case in cases:
        case["right"] = [{i for i, c in enumerate(chunks) if holds(c, need)} for need in case["needs"]]
        case["text"] = "\n".join(filter(None, (case.get("prev"), case["q"])))  # a follow-up is searched with the message before it
        if case["needs"]:
            (answerable if all(case["right"]) else stale).append(case)
    for case in stale:
        print(f"::warning::evals/retrieval.json: no chunk holds the answer to {case['q']!r} any more; not scored")

    await rag.rerank("warm up", (await rag.search("warm up"))[0])
    rows: dict[str, dict[str, list[dict]]] = {"tune": {}, "held": {}}
    times: dict[str, list[float]] = {LIVE: [], BEFORE: []}
    for case in answerable:
        level = min(llm.TIERS[difficulty(case["q"], 2 if "prev" in case else 0)].chunks, 6)
        found, took = await orders(case["text"])
        for path, ms in took.items():
            times[path].append(ms)
        for stage, order in found.items():
            rows[case["part"]].setdefault(stage, []).append({**score(order, case["right"], level), "kind": case["kind"], "q": case["q"]})

    for part, title in (("tune", "tuning part"), ("held", "held-out part")):
        if not rows[part]:
            continue
        count = len(rows[part][LIVE])
        print(f"\n{title}, {count} questions\n{'':<42} hit@4  hit@level  recall@8    MRR  nDCG@8")
        for stage, scored in rows[part].items():
            mean = {k: statistics.mean(r[k] for r in scored) for k in ("hit@4", "hit@level", "recall@8", "MRR", "nDCG@8")}
            print(f"{stage:<42} {sum(r['hit@4'] for r in scored):>3}/{count} {sum(r['hit@level'] for r in scored):>6}/{count} {mean['recall@8']:>9.3f} {mean['MRR']:>6.3f} {mean['nDCG@8']:>7.3f}")
        pairs = list(zip(rows[part][LIVE], rows[part][BEFORE]))
        won, lost = sum(a["hit@4"] > b["hit@4"] for a, b in pairs), sum(a["hit@4"] < b["hit@4"] for a, b in pairs)
        print(f"live against before, hit@4: {won} won, {lost} lost (one-sided sign test p = {sign_test(won, lost):.4f})")
        kinds = {k: [(a["hit@4"], b["hit@4"]) for a, b in pairs if a["kind"] == k] for k in dict.fromkeys(a["kind"] for a, _ in pairs)}
        print("  by kind, before → live: " + ", ".join(f"{k} {sum(b for _, b in v)} → {sum(a for a, _ in v)} of {len(v)}" for k, v in kinds.items()))
    if tuning_only:
        for row in rows["tune"][LIVE]:
            if not row["hit@4"]:
                print(f"  missed: {row['kind']:<10} {row['q']}")

    nowhere = [float(rag.nearest(embeddings._local((c["q"],))[0], 1)[1][0]) for c in cases if c["kind"] == "none"]
    somewhere = [float(rag.nearest(embeddings._local((c["text"],))[0], 1)[1][0]) for c in answerable]
    apart = statistics.mean((a > b) + (a == b) / 2 for a in somewhere for b in nowhere)
    print(f"\nquestions the site does not answer: {len(nowhere)}; closeness tells them from the others with AUC {apart:.2f} (the vectors' number: fusion does not touch it)")
    for path, ms in times.items():
        print(f"{path:<42} {statistics.median(ms):.0f} ms a question (median), {sorted(ms)[int(len(ms) * 0.95)]:.0f} ms (95th percentile), embedding included")

    wrong = await outlasts([c["q"] for c in answerable])
    print("each stage failing: " + ("; ".join(wrong) or "the others still answer, and the next question gets every stage"))
    answered = {path: sum(r["hit@4"] for part in rows.values() for r in part.get(path, [])) for path in (LIVE, BEFORE)}
    failed = False
    if wrong:
        failed = True
        print("::error::A stage that fails takes the search with it (agent/rag.py)")
    if answered[LIVE] < answered[BEFORE]:
        failed = True
        print(f"::error::Hybrid search answers fewer questions than the vectors did ({answered[LIVE]} against {answered[BEFORE]}): re-measure its stages before shipping it (agent/rag.py)")
    if len(stale) > STALE * (len(stale) + len(answerable)):
        failed = True
        print(f"::error::{len(stale)} labels of evals/retrieval.json match nothing on the site any more: bring them up to date")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
    sys.exit(asyncio.run(main()))
