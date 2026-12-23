"""Does the answer bank answer the question that was asked? Offline: the local embedding model, no keys, no quota.

    python -m evals.bank_match_eval

No model reads the question before a stored answer goes out, so a wrong match is a wrong answer said with confidence,
while a miss only means the writer answers as it does for every other question. evals/bank_match.json holds, per
stored question, other ways to ask it (short and misspelled ones too, none of them a stored phrasing), and neighbouring
questions no stored answer answers (same employer, project or topic, different ask). They are in two parts: agent/cache.py
was tuned on choose; held_out was read once, after that.

Gated, in both parts: no wrong hit, and at least MIN_SERVED of the paraphrases still answered (a bank that matches
nothing would pass the first). A bank that is switched off as stale is still measured: matching depends on its
phrasings, not on its answers.

Reported, not gated: same_words, different questions made only of a stored question's own words, which the word check
can't tell apart. Each got a wrong answer when it was listed, so the count can only show an improvement.
"""

import asyncio
import json
import sys
from pathlib import Path

import numpy as np

from agent import cache, embeddings

DATA = json.loads((Path(__file__).parent / "bank_match.json").read_text(encoding="utf-8"))
MIN_SERVED = 0.05


async def main() -> int:
    info = json.loads((cache.DATA_DIR / "answers.json").read_text(encoding="utf-8"))
    if info["model"] != cache.TAG:
        print("::notice::answer bank: built with another embedding model, so it is switched off and its matching was not measured")
        return 0
    with np.load(cache.DATA_DIR / "answers.npz") as data:
        loaded = data["vectors"], data["intent"], info["intents"]
    cache.bank = lambda: loaded
    phrasings = {" ".join(cache._words(p)) for i in info["intents"] for p in (i["q"], *i["paraphrases"])}
    stored = {i["q"] for i in info["intents"] if i.get("text")}  # one without an answer has nothing to serve
    same_answer = {q: set(group) for group in DATA["same_answer"] for q in group}
    if missing := sorted(stored - set(DATA["choose"]["same"])):
        print(f"::notice::answer bank: no matching cases for {missing} (evals/bank_match.json)")

    failed = False
    for part in ("choose", "held_out"):
        cases = [(q, intent) for intent, asked in DATA[part]["same"].items() for q in asked] + [(q, "") for q in DATA[part]["other"]]
        vectors = await embeddings.ENGINES[0].embed([q for q, _ in cases])
        served, wrong = 0, []
        for (question, intent), vector in zip(cases, vectors):
            if (hit := cache.from_bank(question, vector)) is None:
                continue
            if intent and hit["q"] in same_answer.get(intent, {intent}):
                served += " ".join(cache._words(question)) not in phrasings  # one the bank has since learned proves nothing
            else:
                wrong.append(f"{question!r} got the answer to {hit['q']!r} ({hit['score']})")
        asked = sum(intent in stored and " ".join(cache._words(q)) not in phrasings for q, intent in cases)
        share = served / asked
        failed |= bool(wrong) or share < MIN_SERVED
        print(f"{'FAIL' if wrong or share < MIN_SERVED else 'ok  '} {part}: {len(wrong)} wrong hits (0 allowed) in {len(DATA[part]['other'])} "
              f"neighbouring questions and {asked} paraphrases; {served} paraphrases served, {share:.0%} (at least {MIN_SERVED:.0%})")
        for line in wrong:
            print(f"       {line}")
    vectors = await embeddings.ENGINES[0].embed(DATA["same_words"])
    known = sum(cache.from_bank(q, v) is not None for q, v in zip(DATA["same_words"], vectors))
    print(f"note same_words: {known} of {len(DATA['same_words'])} known look-alike questions still get a stored answer (not gated)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
