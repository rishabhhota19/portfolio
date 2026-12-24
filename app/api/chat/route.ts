import { after } from "next/server";
import site from "@/content/site.json";
import { CHAT_TOKEN_HEADER, LIMITS } from "@/lib/chat-types";
import { ABORTED, askAgent, BROKEN, splitMeta } from "@/lib/server/agent";
import { isBot } from "@/lib/server/bot";
import * as events from "@/lib/server/events";
import { ipHash, issueChatToken, verifyChatToken } from "@/lib/server/request";
import { allow, envNumber, refundDailyBudget, spendDailyBudget } from "@/lib/server/store";
import { chatRequest, json } from "@/lib/server/validate";

export const maxDuration = 60;

const DAILY_BUDGET = envNumber("DAILY_LLM_BUDGET", 3000);
// One network's share of the day: well below the whole budget, so one network (or a script on it) can't spend the
// site's day and leave every other visitor with "a short break" until midnight UTC. Colleagues in one office share
// an address, so it is still several full chats (a chat is at most LIMITS.maxSessionMessages questions).
const NETWORK_DAILY = envNumber("DAILY_LLM_PER_NETWORK", 150);
const NEW_CHATS_PER_HOUR = 12; // conversations one network may start in an hour

// retryAfter: how long the chat panel rests (input off, "Try again" on the failed turn) before it tries by itself.
const offline = (message: string, retryAfter: number, headers: HeadersInit) => json({ error: "offline", message, retryAfter }, 503, headers);
const RESTING = "I'm taking a short break. The quick answers below still work — or share your details and Mr. Hota will reply.";

/**
 * Security gateway for the chat. Checks bots, input, rate limits and the daily budget,
 * then streams the answer from the Python agent (api/index.py) straight through — minus its admin-only "meta"
 * line, which goes to the admin dashboard once the answer is done.
 */
export async function POST(req: Request) {
  if (await isBot()) {
    const message = `Sorry, the site's bot check stopped that message. Try again in a moment, or email Mr. Hota at ${site.email}.`;
    return json({ error: "forbidden", message }, 403);
  }

  const parsed = chatRequest.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ error: "bad_request", message: "That message couldn't be read." }, 400);
  const { conversationId, earlier, messages, token } = parsed.data;
  const sessionId = parsed.data.sessionId ?? conversationId; // older tabs don't send a visit id yet
  const ip = ipHash(req);

  // The visit and conversation ids are the browser's own, so the limits below trust them only once this route has
  // issued them a token (the header on its first answer). A message without a valid one starts a conversation, and a
  // network may start only so many an hour: making up new ids to slip the per-visit and per-chat limits uses those up.
  const continuing = verifyChatToken(sessionId, conversationId, token);
  if (!continuing && !(await allow(`chat:start:${ip}`, NEW_CHATS_PER_HOUR, 3600))) {
    return json({ error: "rate_limited", message: "That's a lot of new chats from your network — give it a few minutes and try again." }, 429);
  }
  // From here the conversation has started, so every answer carries its token, a refusal or a rest included: a visitor
  // retrying while the agent rests is continuing the same chat, not starting new ones.
  const issued = { [CHAT_TOKEN_HEADER]: issueChatToken(sessionId, conversationId) };
  // Per visitor first; the per-network limit is looser because colleagues in one office share an IP.
  if (!(await allow(`chat:visit:${sessionId}`, 20, 600)) || !(await allow(`chat:ip:${ip}`, 60, 600))) {
    return json({ error: "rate_limited", message: "You're sending messages quickly — give it a minute and try again." }, 429, issued);
  }
  if (!(await allow(`chat:conv:${conversationId}`, LIMITS.maxSessionMessages, 86_400))) {
    return json({ error: "chat_limit", message: "That's the limit for one chat. Leave your details and Mr. Hota will take it from here." }, 429, issued);
  }

  // Model calls are counted twice: against this network's share of the day, then the site's whole budget. Both are
  // given back only when no model ran for the reply: the agent was unavailable, or answered without one. A visitor
  // who leaves early gets nothing back, whenever they leave: the agent runs the turn's models before its first line.
  const share = `budget-net:${ip}` as const;
  if (!(await spendDailyBudget(NETWORK_DAILY, share))) {
    return json({ error: "chat_limit", message: "That's as many answers as your network gets today. Leave your details and Mr. Hota will reply." }, 429, issued);
  }
  if (!(await spendDailyBudget(DAILY_BUDGET))) {
    await refundDailyBudget(share);
    return offline(RESTING, 300, issued); // today's model calls are spent: a retry won't help for a while
  }
  const refund = () => Promise.all([refundDailyBudget(), refundDailyBudget(share)]);

  const answer = await askAgent(req, conversationId, sessionId, { earlier, messages });
  if ("miss" in answer) {
    if (answer.miss === "aborted") return json({ error: "cancelled" }, 499); // nobody is waiting; the models may have run
    await refund();
    return offline(RESTING, 30, issued); // the agent is restarting or every model is paused: a retry in half a minute usually works
  }

  const { stream, meta } = splitMeta(answer.body, req.signal);
  after(async () => {
    const m = await meta;
    if (m === ABORTED) return; // the visitor stopped the answer part-way: the model still ran, so its call stays counted
    if (m === BROKEN) {
      // The agent's stream failed part-way. Its models ran, so nothing is given back; the dashboard shows the turn.
      return events.record({ type: "turn", sid: sessionId, page: parsed.data.page, intent: "broken", why: "stream:broke" }, { "intent:broken": 1 });
    }
    if (!m || !(m.tokens_in + m.tokens_out)) await refund(); // greeting, cache, refusal, page jump: no model
    if (m) await events.turn({ ...m, sessionId, page: parsed.data.page });
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8", // agent events, one JSON object per line
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      ...issued,
    },
  });
}
