"""End-of-chat summary for Rishabh's Google Sheet. The transcript itself is never stored.

Summaries run on the router like answers, but only on cheap high-quota models (never Groq, which chat needs most);
if those are busy, no summary comes back and the gateway writes a plain one — so summaries can never starve the chat.

Only the chat goes to a model. What a visitor types into "Share your details" (name, email, phone, note) goes to the
Sheet and Rishabh's inbox and nowhere else: the gateway adds it to the row itself. The model is told only that the
form was filled in, so it can still judge how serious the visitor is and write a next step.
"""

import json
import re

from langchain_core.messages import HumanMessage, SystemMessage

from . import guard, llm, router, usage
from .prompts import SUMMARY_PROMPT

TIER = llm.Tier(chunks=0, history=0, max_tokens=300, effort="low", timeout=15, pool=llm.SUMMARY_POOL)
NO_SUMMARY = {"summary": "", "model": "none"}  # the gateway's plain summary takes over (lib/server/agent.ts)


SHARED_DETAILS = ("\n(After this the visitor filled in the contact form so Rishabh can reply. Their name, email and "
                  "note are with Rishabh and are not shown here: leave those fields empty.)")


async def summarize(messages: list[dict], session_id: str = "", shared_details: bool = False) -> dict:
    # Someone in distress got the care reply: what they said goes to no other model and into no Sheet, whatever ended
    # the chat (closing it, a lead, a booking). The gateway's plain summary counts messages and quotes none.
    if any(m["role"] != "user" and guard.CARE in m["content"] for m in messages):
        return NO_SUMMARY
    transcript = "\n".join(f"{'Visitor' if m['role'] == 'user' else 'Agent'}: {m['content']}" for m in messages)
    if shared_details:
        transcript += SHARED_DETAILS
    prompt = [SystemMessage(SUMMARY_PROMPT), HumanMessage(transcript)]

    models = [llm.M[n] for n in TIER.pool if llm.M[n].available]
    fit = lambda m: (prompt, False) if llm.fits(m, llm.estimate_tokens(prompt), TIER.max_tokens) else None  # noqa: E731
    answer = await router.run(models, TIER, fit, role="summary")
    if not answer:
        return NO_SUMMARY
    await usage.add_to_session(session_id, {"summary_tokens": answer.tokens_in + answer.tokens_out})
    match = re.search(r"\{.*\}", answer.text, re.S)
    try:
        return {**json.loads(match.group(), strict=False), "model": answer.model} if match else NO_SUMMARY
    except json.JSONDecodeError:
        return NO_SUMMARY  # malformed JSON
