"""Session memory: what Dumbledore keeps for one conversation, whichever model or server answers the next turn.

The browser sends the transcript each turn. Per conversation the agent keeps a small working memory in Redis, for two
hours after the last message and deleted at End chat, and none of it is the visitor's words:
  pages    for each earlier turn, the site pages it read and the page it showed: titles and paths from the site
           itself, so a long chat still knows what it covered: the prompt carries only the last reply word for word
           (loop.Turn), and the visitor's own messages come with each turn from the browser, never from here
  replies  a fingerprint (hash) of each reply the agent sent, so a reply the browser sends back can be checked as
           one the agent really wrote (loop.verified): a forged "assistant" turn is dropped, never read as ours
  cleared  a fingerprint (hash) of a message Gate 1's words refused and the judge cleared (JUDGE=rescue): a pasted job
           description that was answered once. The browser sends it again with every later question, and without this
           the rules would drop it from the conversation they had just been overruled on
  tokens   the conversation's spend so far, for economy mode (graph.recall)
Nothing of a question is kept in words, not even the search words a model wrote from it. A visitor in distress leaves
nothing.
It's plain JSON, so any model continues it, any Vercel instance reads it, and when Redis is unreachable the agent
answers from the transcript alone (and, with no fingerprints to check against, from the visitor's messages only).
"""

import hashlib
import json
import re
import time
from dataclasses import asdict, dataclass, field

from .usage import _client as redis_client

TTL = 7_200  # seconds a conversation's memory lives after its last turn
MAX_TURNS = 16  # earlier turns kept, one line each
MAX_PAGES = 4  # pages kept per turn
MAX_REPLIES = 16  # fingerprints kept: the browser sends the last 2 replies back, a tab opened before 24 Dec 2026 up to 6
ECONOMY_TOKENS = 60_000  # a conversation past this spend runs in economy mode: one tool round, shorter answers


ANSWER_CHARS = 3000  # the browser sends an answer back clipped to this many UTF-16 units (lib/chat-types.ts LIMITS)


def as_sent_back(reply: str) -> str:
    """A reply as the browser sends it back as history: clip() in lib/chat-types.ts, which cuts at ANSWER_CHARS UTF-16
    units and never leaves half an emoji."""
    units = reply.encode("utf-16-le")
    if len(units) <= ANSWER_CHARS * 2:
        return reply
    cut = units[: ANSWER_CHARS * 2]
    if 0xD800 <= int.from_bytes(cut[-2:], "little") <= 0xDBFF:
        cut = cut[:-2]
    return cut.decode("utf-16-le")


def fingerprint(reply: str) -> str:
    """A reply's fingerprint: the same text gives the same one, and the text can't be read back from it. Taken of the
    reply as the browser will send it back, so a long answer is still recognised as the agent's own next turn."""
    return hashlib.sha256(as_sent_back(reply).encode()).hexdigest()[:24]


@dataclass
class Memory:
    pages: list[dict] = field(default_factory=list)  # per earlier turn: {"read": [[label, path], …], "shown": path}
    replies: list[str] = field(default_factory=list)  # fingerprints of the replies sent, oldest first
    cleared: list[str] = field(default_factory=list)  # fingerprints of the visitor's messages the judge cleared
    turns: int = 0
    tokens: int = 0

    @property
    def economy(self) -> bool:
        return self.tokens >= ECONOMY_TOKENS

    def wrote(self, reply: str) -> bool:
        """Did the agent send this reply in this conversation?"""
        return fingerprint(reply) in self.replies

    def was_cleared(self, message: str) -> bool:
        """Did the judge clear exactly this message in this conversation, after the rules refused it?"""
        return fingerprint(message) in self.cleared

    def notes(self, turns: int = MAX_TURNS) -> str:
        """The block the writer sees: what each earlier turn read and showed, oldest first; the newest `turns` of them."""
        lines = []
        for turn in self.pages[-turns:] if turns else []:
            read = ", ".join(f"{label} ({path})" for label, path in turn.get("read", []))
            shown = turn.get("shown", "")
            lines.append("- " + "; ".join(part for part in (f"read {read}" if read else "", f"showed {shown}" if shown else "") if part))
        return "\n".join(lines)

    def remember(self, read: list[tuple[str, str]], shown: str, tokens: int, reply: str, cleared: str = "") -> None:
        """Folds a finished turn in: the pages it read and showed, its spend, its reply's fingerprint, and the question's
        when the judge cleared it (`cleared`)."""
        self.turns += 1
        self.tokens += max(tokens, 0)
        if read or shown:
            self.pages.append({"read": [list(page) for page in read[:MAX_PAGES]], "shown": shown})
            del self.pages[:-MAX_TURNS]
        if reply:
            self.replies.append(fingerprint(reply))
            del self.replies[:-MAX_REPLIES]
        if cleared:
            self.cleared.append(fingerprint(cleared))
            del self.cleared[:-MAX_REPLIES]


_local: dict[str, tuple[str, float]] = {}  # key → (json, expires at): this process only, when Redis isn't there


def _key(conversation_id: str) -> str | None:
    return f"mem:{conversation_id}" if re.fullmatch(r"[\w-]{8,64}", conversation_id or "") else None


def _parse(raw: str) -> Memory:
    """A stored memory. Fields of the memory before 3 Dec 2026 ("summary" lines with the question's words, "points"
    with search words) are not read, and the next save drops them."""
    try:
        data = json.loads(raw)
        return Memory(pages=[p for p in data.get("pages") or [] if isinstance(p, dict)],
                      replies=[r for r in data.get("replies") or [] if isinstance(r, str)],
                      cleared=[c for c in data.get("cleared") or [] if isinstance(c, str)],
                      turns=int(data.get("turns") or 0), tokens=int(data.get("tokens") or 0))
    except (ValueError, TypeError, AttributeError):
        return Memory()


async def load(conversation_id: str) -> Memory:
    key, redis = _key(conversation_id), redis_client()
    if not key:
        return Memory()
    if redis:
        try:
            raw = await redis.get(key)
            return _parse(raw) if raw else Memory()
        except Exception as err:
            print(f"[memory] redis read failed: {err}")
    raw, expires = _local.get(key, ("", 0.0))
    return _parse(raw) if raw and expires > time.time() else Memory()


async def save(conversation_id: str, memory: Memory) -> None:
    key, redis = _key(conversation_id), redis_client()
    if not key:
        return
    raw = json.dumps(asdict(memory), ensure_ascii=False)
    if redis:
        try:
            await redis.set(key, raw, ex=TTL)
            return
        except Exception as err:
            print(f"[memory] redis write failed: {err}")
    if len(_local) > 2000:
        _local.clear()
    _local[key] = (raw, time.time() + TTL)


async def forget(conversation_id: str) -> None:
    """End chat: the working memory goes with the conversation."""
    key, redis = _key(conversation_id), redis_client()
    if not key:
        return
    _local.pop(key, None)
    if redis:
        try:
            await redis.delete(key)
        except Exception as err:
            print(f"[memory] redis delete failed: {err}")
