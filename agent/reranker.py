"""The second vote on the first stage's order: a small cross-encoder reads the question and each passage together.

    question + the first stage's 8 chunks ─► cross-encoder/ms-marco-TinyBERT-L-2-v2 (int8 ONNX, 4 MB) scores each pair
    (vectors and BM25 fused, rag.search)   ─► its order is fused with the first stage's, 1:2 (rag.rerank) ─► the best 4

Why a vote and not the decision: measured 19 Nov 2026 on 24 questions (10 about a whole section, 14 naming one page)
with eight cross-encoders in int8 — bge-reranker-base (the one Cloudflare hosts), MiniLM L-2/L-4/L-6, TinyBERT L-2,
Jina tiny and turbo, mxbai-xsmall. Deciding the order alone, every one ranked worse than the embedding model's own
order (MRR 0.81–0.93 against 1.000): small MS MARCO rerankers put the "new research, turned into a working demo"
service first on research questions. Fused with the first stage, the first stage counting double, none cost a rank 1
and the section questions stayed at 10/10: the cross-encoder breaks near-ties and cannot overrule a clear first stage.
TinyBERT does that for 4 MB and about 25 ms per question on one CPU core; the others cost 5–80× more for the same
result. evals/rerank_ab.py re-measures it against the first stage alone.

The first stage was the vectors alone then. Behind the fused one (24 Dec 2026, 137 held-out questions of
evals/retrieval.json) the vote finds no answer the first stage missed (125 with and without it) but puts the right
passage nearer the top (MRR 0.793 without, 0.812 with), and deciding alone it is no better (124, 0.790).

The model shares the embedding model's WordPiece vocabulary (bert-base-uncased), so agent/wordpiece.py tokenizes the
pairs with the tokenizer file already shipped. If the model cannot load, the first stage's order stands and this server
instance stops trying; if it fails on one question, only that question keeps the first stage's order. Model:
https://huggingface.co/cross-encoder/ms-marco-TinyBERT-L-2-v2 (Apache-2.0), int8 export
https://huggingface.co/Xenova/ms-marco-TinyBERT-L-2-v2.
"""

import asyncio
from functools import lru_cache

import numpy as np

from .config import DATA_DIR
from .embeddings import FOLDER as TOKENIZER_FOLDER

MODEL = "cross-encoder/ms-marco-TinyBERT-L-2-v2"
FILE = DATA_DIR / "reranker" / "model_quantized.onnx"

_off = False  # the model could not load on this instance: the first stage's order stands from then on


async def order(question: str, texts: list[str]) -> list[int] | None:
    """The cross-encoder's order of these texts for the question (positions, best first), or None when it cannot run."""
    global _off
    if _off or not texts or not FILE.exists():
        return None
    try:
        await asyncio.to_thread(_session)
    except Exception as err:
        _off = True
        print(f"[reranker] off for this instance ({type(err).__name__}: {err}); the first stage's order stands")
        return None
    try:
        scores = await asyncio.to_thread(_scores, question, tuple(texts))
    except Exception as err:  # this question's own input: the next visitor's gets its vote all the same
        print(f"[reranker] failed on one question ({type(err).__name__}); the first stage's order stands for it")
        return None
    return [int(i) for i in np.argsort(-scores, kind="stable")]


@lru_cache
def _session():
    """The model, loaded once per server instance, on one thread — a function has one vCPU."""
    import onnxruntime as ort  # imported on first use

    from .wordpiece import WordPiece

    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    return WordPiece(TOKENIZER_FOLDER / "tokenizer.json"), ort.InferenceSession(str(FILE), options, providers=["CPUExecutionProvider"])


def _scores(question: str, texts: tuple[str, ...]) -> np.ndarray:
    """One relevance score a pair, one pair at a time: in a batch the int8 model picks its scales over all the pairs, so a
    pair's score moved with the others (the order changed on 5 of 20 questions), and the padding cost a third more time
    (23 Dec 2026). The embeddings are run the same way for the same reason (embeddings.VERSION)."""
    tokenizer, session = _session()
    scores = []
    for ids, mask, segments in zip(*tokenizer.pairs(question, list(texts))):
        size = sum(mask)  # without the padding
        logits = session.run(None, {"input_ids": np.array([ids[:size]], dtype="int64"), "attention_mask": np.array([mask[:size]], dtype="int64"),
                                    "token_type_ids": np.array([segments[:size]], dtype="int64")})[0]
        scores.append(float(logits.reshape(-1)[0]))
    return np.array(scores)
