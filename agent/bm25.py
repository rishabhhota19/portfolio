"""Keyword search over the chunks: BM25 on three-letter pieces of words, in NumPy (rag.py fuses it with the vectors).

    "publications" ─► " pu" "pub" "ubl" "bli" … "ons" "ns "      each piece scored by BM25: rare pieces count for more

Pieces, not whole words, because the search this replaced (rank-bm25 on whole words) lost on the edges of words:
"publications" did not match "publication", "retinopthy" matched nothing, and a word before a full stop ("LangGraph.")
was a different word. Pieces cover endings, misspellings and compound names ("bge-small" / "bge small") with one rule
and no stemmer or synonym list. Measured 23 Dec 2026 on the tuning part of evals/retrieval.json (90 questions): on its
own it answers 11 of the 12 misspelled questions within 4 passages, against 7 with the old search or with stemmed words;
fused with the vectors, pieces, stemmed words and both together tie (81 to 82), so the one that needs no package stays.

A chunk has three fields: its own text, its page's title and its page's keywords. Each piece's count is evened out by
the length of its field before they are added up (BM25F), so a page with 40 keywords does not drown its own text. The
fields count the same and K1 and B are the usual values: nothing here was fitted to the test questions.
"""

import re
from collections import Counter

import numpy as np

K1, B = 1.2, 0.75
STOPWORDS = set("a an and are about can did do does for from has have he him his how i in is it me of on or "
                "rishabh tell than that the their this to was what when where which who why with would you your".split())
# a word, with the joints inside a name kept: "bge-small", "3.5", "QLoRA", "C++"
WORD = re.compile(r"\w+(?:[.+#'’/–-]\w+)*[+#]*")


def pieces(text: str) -> list[str]:
    """The three-letter pieces of every word that says something, with a space for the word's start and end."""
    found = []
    for word in WORD.findall(text.lower()):
        if word not in STOPWORDS and (len(word) > 1 or word.isdigit()):
            edged = f" {word} "
            found += [edged[i : i + 3] for i in range(len(edged) - 2)]
    return found


class BM25:
    """One row a piece, one column a chunk: what that piece adds to the chunk's score."""

    def __init__(self, fields: list[list[str]]) -> None:
        """`fields`: for each field, its text in every chunk."""
        counts = [[Counter(pieces(text)) for text in texts] for texts in fields]
        self.rows = {p: i for i, p in enumerate(dict.fromkeys(p for field in counts for chunk in field for p in chunk))}
        n = len(fields[0])
        found = np.zeros((len(self.rows), n), dtype="float32")
        for field in counts:
            lengths = np.array([chunk.total() for chunk in field], dtype="float32")
            evened = 1 - B + B * lengths / max(float(lengths.mean()), 1.0)
            for i, chunk in enumerate(field):
                found[[self.rows[p] for p in chunk], i] += np.fromiter(chunk.values(), dtype="float32") / evened[i]
        holders = (found > 0).sum(axis=1, keepdims=True)
        self.adds = np.log(1 + (n - holders + 0.5) / (holders + 0.5)) * found / (K1 + found)

    def best(self, query: str, k: int) -> list[int]:
        """The k chunks that match the query's words best, best first; fewer (or none) when fewer match at all."""
        rows = [self.rows[p] for p in dict.fromkeys(pieces(query)) if p in self.rows]
        scores = self.adds[rows].sum(axis=0)
        return [int(i) for i in np.argsort(-scores, kind="stable")[:k] if scores[i] > 0]
