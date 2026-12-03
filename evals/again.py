"""Asking a failed eval case once more, and when.

One answer is one sample of a writer, so the model evals ask a case that failed on form a second time and count the
failure only if it happens twice (each eval says which failures are never excused: a leak, an invented number,
forbidden content).

The second ask waits for the usual writer. The provider rate-limits a model now and then (seven 429s in one CI run,
15 Nov 2026); the agent, or the gateway, then rests that model for a minute and the next one in the pool stands in,
as it should for a visitor. But a stand-in's answer is not what these evals were written against: in three runs in
a row a stand-in's long or loosely worded reply failed a case that the usual writer passes every time. So when the
failed answer came from a stand-in, the second ask comes after the rest is over.

Who stood in is read from the turn itself: the writer step's `tried` list, the models that were actually asked, in
order (the router's own list on the direct path, the gateway's x-dumbledore-tried header through the gateway). Each
model asked either answered or failed, and the walk stops at the one that answered, so the last name is the writer:
the answer came from a stand-in when the first model asked is not the last. (Through the gateway the list holds
registry names and state["model"] a "provider/model" label, so the list is compared with itself.) Until 3 Dec 2026
this compared the writer with this machine's own first choice (llm.candidates), which through the gateway is not the
gateway's pool, so in CI the gateway's usual writer counted as a stand-in and a real stand-in did not (audit L42).
"""

import asyncio

from agent.graph import UNANSWERED

RESTING = 65  # seconds: a rate-limited writer rests for 60 (router.on_error, the gateway's pause)
NOT_A_WRITER = ("router", "bank", "cache", "", *UNANSWERED)


def tried(answer: dict) -> list[str]:
    """The models asked for this answer, in order: from a graph state (its trace) or an eval's row (respond/tried)."""
    step = next((t for t in answer.get("trace", []) if t.get("step") == "respond"), None) or answer.get("respond") or {}
    return list(step.get("tried") or answer.get("tried") or [])


def stood_in(answer: dict) -> bool:
    """Was this answered by a writer other than the first one asked?"""
    if answer.get("model", "") in NOT_A_WRITER:
        return False
    asked = tried(answer)
    return bool(asked) and asked[-1] != asked[0]


async def wait(answer: dict, usual: float = 3) -> None:
    """The pause before a second ask: the usual one, or long enough for a rested first-choice writer to be back."""
    await asyncio.sleep(RESTING if stood_in(answer) else usual)
