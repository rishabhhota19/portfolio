"""L0 answers — instant, no LLM tokens, and still working when every model is busy. Two kinds, first questions only
(later ones depend on the chat so far):

  - exact cache (Redis, a day): the same question again, word for word. Only answers that passed every gate are put
    here (graph.check, Gate 5), so a bad answer can't be repeated to the next visitor. It belongs to the deployed site:
    evals and local runs neither read it (they test the live pipeline) nor write it (no visitor is served their answers).
  - answer bank (agent/data/answers.*, built by `python -m agent.build_answers`): common questions asked any way at
    all. Each canonical question has paraphrases; a new question whose embedding is clearly nearest one intent, and
    which says nothing that intent's phrasings don't, gets its answer — written by the agent and checked against the
    evals before it went in. No model reads the question first, so anything else goes to the writer.

Both are keyed to a hash of the site's content and of everything fixed the live writer reads (its prompt and its tools),
so editing any of them retires old answers automatically.
"""

import hashlib
import json
import re
import time
import unicodedata
from functools import lru_cache

import numpy as np
from langchain_core.utils.function_calling import convert_to_openai_tool

from . import prompts
from .config import DATA_DIR, KNOWLEDGE, env
from .embeddings import TAG
from .research import TOOLS
from .usage import _client as redis_client

TTL = 86_400


def answer_content(knowledge: dict) -> dict:
    """The site data an answer can depend on. Which pages are private, which show in the header nav and the words that
    name a section only steer the page chrome (content/site.json): changing them can't make a stored answer wrong, so it
    shouldn't retire the bank."""
    site = {k: v for k, v in knowledge["site"].items() if k != "private"}
    site["sections"] = [{k: v for k, v in s.items() if k not in ("nav", "words")} for s in site["sections"]]
    return {**knowledge, "site": site}


# Content, the writer's fixed prompt text and its tools as the model is shown them: answers written before any of them
# changed are never served again. (Until 3 Dec 2026 this hashed the retired planner's prompt and not the live writer's
# tools or closing lines, so an edit to those left stale answers in the bank: audit M13.)
WRITER_TOOLS = json.dumps([convert_to_openai_tool(t) for t in TOOLS], sort_keys=True)
VERSION = hashlib.sha1((json.dumps(answer_content(KNOWLEDGE), sort_keys=True) + prompts.VERSION + WRITER_TOOLS).encode()).hexdigest()[:10]
_memory: dict[str, tuple[str, float]] = {}

# ── exact cache ─────────────────────────────────────────────────────────────


MAX_CACHED = 160  # characters: the site's suggested questions are all shorter; long ones are too specific to repeat


def _words(text: str) -> list[str]:
    # "Where did he study??" = "where did he study". Letters of every script count, so text in another language can't
    # vanish from the key and make an edited question look like a common one.
    return re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKC", text).casefold()).split()


def _key(question: str) -> str:
    return f"ans:v3:{VERSION}:{hashlib.sha1(' '.join(_words(question)).encode()).hexdigest()[:16]}"


def cacheable(question: str) -> bool:
    return len(question.strip()) <= MAX_CACHED


def on() -> bool:
    """The exact cache serves the deployed site's visitors (VERCEL is set there) unless ANSWER_CACHE=off. Anywhere else
    (CI's evals, the bank build, a laptop) it is off, even with the site's Redis in reach: an eval must test the live
    pipeline, and nothing an eval writes may be served to a visitor."""
    return bool(env("VERCEL")) and env("ANSWER_CACHE") != "off"


async def get(question: str) -> dict | None:
    """{"text": answer, "links": [...]} or None."""
    if not on():
        return None
    key, redis, raw = _key(question), redis_client(), None
    if redis:
        try:
            raw = await redis.get(key)
        except Exception as err:
            print(f"[cache] redis read failed: {err}")
    if raw is None and (hit := _memory.get(key)) and hit[1] > time.time():
        raw = hit[0]
    return json.loads(raw) if raw else None


async def put(question: str, text: str, links: list[dict]) -> None:
    if not cacheable(question) or not on():
        return
    key, redis, raw = _key(question), redis_client(), json.dumps({"text": text, "links": links})
    if redis:
        try:
            await redis.set(key, raw, ex=TTL)
            return
        except Exception as err:
            print(f"[cache] redis write failed: {err}")
    _memory[key] = (raw, time.time() + TTL)


# ── answer bank ─────────────────────────────────────────────────────────────

MIN_SCORE = 0.90  # nearest paraphrase must be this similar (cosine) …
MIN_LEAD = 0.05  # … and this much closer than any other intent
# Alone, the two let a neighbouring question through: "Who gave him the award at Simplilearn?" is 0.98 from "Which award
# did he win at Simplilearn?", closer than most real paraphrases. So every word of the question must also be one that
# intent's phrasings use (in_its_words): a question that brings anything new is the writer's.
# Measured 23 Dec 2026 (evals/bank_match_eval.py, questions kept aside until the choice was made): the scores alone gave
# 18 of 161 neighbouring questions a wrong answer and served 49% of real paraphrases; with the words, 0 and 9%. No score
# (0.98 still let one through in the choosing set) and no cut on the reranker's score did better at 0 wrong.
# What it can't see: a different question made only of the stored one's words. "What was the sales training chatbot used
# for?" gets the tools it was built with. The known ones are same_words in evals/bank_match.json, reported on every run.


def bank_stale() -> bool | None:
    """Was the committed answer bank built for other content, another writer prompt or tools, or another embedding
    model, so that it is switched off? None when there is no bank or it is switched off on purpose (ANSWER_BANK=off)."""
    meta = DATA_DIR / "answers.json"
    if env("ANSWER_BANK") == "off" or not meta.exists():
        return None
    try:
        info = json.loads(meta.read_text(encoding="utf-8"))
    except ValueError:
        return True
    return info.get("version") != VERSION or info.get("model") != TAG


@lru_cache
def starter_answers() -> frozenset[str]:
    """The starter quick answers (content/starters.json, which the bank build copies into answers.json). The browser
    shows them itself, so they come back as history the agent never sent: they are checked against this instead."""
    meta = DATA_DIR / "answers.json"
    try:
        intents = json.loads(meta.read_text(encoding="utf-8")).get("intents", []) if meta.exists() else []
    except ValueError:
        return frozenset()
    return frozenset(i["text"] for i in intents if i.get("source") == "starter" and i.get("text"))


@lru_cache
def bank() -> tuple[np.ndarray, np.ndarray, list[dict]] | None:
    meta, vecs = DATA_DIR / "answers.json", DATA_DIR / "answers.npz"
    if env("ANSWER_BANK") == "off" or not (meta.exists() and vecs.exists()):
        return None
    info = json.loads(meta.read_text(encoding="utf-8"))
    if info["version"] != VERSION or info.get("model") != TAG:
        return None  # built for older content, or with another embedding model (or another way of running it): don't serve it
    with np.load(vecs) as data:
        return data["vectors"], data["intent"], info["intents"]


def in_its_words(question: str, intent: dict) -> bool:
    """Does the question use only words that this intent's stored phrasings use?"""
    known = {word for phrasing in (intent["q"], *intent["paraphrases"]) for word in _words(phrasing)}
    return known.issuperset(_words(question))


def from_bank(question: str, vector: np.ndarray | None) -> dict | None:
    """The bank's answer if the question is clearly one of its intents, else None. An intent whose answer failed the
    build's checks has no text: its questions are the writer's, not a neighbouring intent's."""
    loaded = bank()
    if vector is None or loaded is None:
        return None
    vectors, owner, intents = loaded
    sims = vectors @ vector
    best = np.full(len(intents), -1.0)
    np.maximum.at(best, owner, sims)  # each intent's closest paraphrase
    first, second = np.argsort(-best)[:2]
    if intents[first].get("text") and best[first] >= MIN_SCORE and best[first] - best[second] >= MIN_LEAD and in_its_words(question, intents[first]):
        return {**intents[first], "score": round(float(best[first]), 3)}
    return None
