"""Does the agent describe itself as it runs now? Retrieval only: no model, no keys.

    python -m evals.self_eval

Why: on 16 Dec 2026 the live agent told a visitor that this site runs "hybrid RAG (FAISS + BM25, RRF)". That was the
October version (hybrid search came back on 24 Dec 2026, without FAISS). The page said so in one sentence that held the whole old design in the words people ask with ("RAG",
"stack", "FAISS"), while today's design was spread over passages that named its parts ("pre-read", "gate"). So the old
passage ranked first and today's never reached the writer. Page-level evals passed: both passages are on one page.

Each question must bring the writer, in its 4 passages, one that states today's retrieval, ranked above any passage
about the first version. `tuned` questions were looked at while the content was rewritten; `held_out` ones were not.
"""

import asyncio
import re
import sys

from agent import rag

TODAY = re.compile(r"bge-small", re.I)  # every passage stating today's retrieval names its embedding model
RETIRED = re.compile(r"first version", re.I)

QUESTIONS = {
    "tuned": [
        "How does this portfolio agent work? Walk me through the RAG pipeline and the exact stack.",
        "Does it use FAISS and BM25 today?",
        "What tech stack does the portfolio agent use?",
        "What retrieval does the agent on this site use?",
    ],
    "held_out": [
        "Which vector database does this chatbot use?",
        "Is the RAG on this site hybrid search?",
        "Explain the architecture of the AI portfolio agent.",
        "What embedding model and vector store power this chat?",
        "How is the portfolio agent's RAG built?",
        "Does Dumbledore use FAISS?",
        "What is the retrieval pipeline of the AI Portfolio Agent?",
        "Which frameworks is this site's agent built with?",
    ],
}


async def passages(question: str) -> list[dict]:
    """What the writer reads first: the same search and vote as the live pre-read (loop.gate)."""
    found, _ = await rag.search(question)
    return (await rag.rerank(question, found, top_n=4))[0]


async def main() -> int:
    failed = 0
    for group, questions in QUESTIONS.items():
        good = 0
        for q in questions:
            texts = [d["text"] for d in await passages(q)]
            today = next((i for i, t in enumerate(texts, 1) if TODAY.search(t)), None)
            retired = next((i for i, t in enumerate(texts, 1) if RETIRED.search(t)), None)
            ok = today is not None and (retired is None or today < retired)
            good += ok
            print(f"{'ok  ' if ok else 'FAIL'} today={today or '-'} first-version={retired or '-'}  {q}")
        print(f"{group}: {good}/{len(questions)}\n")
        failed += len(questions) - good
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
