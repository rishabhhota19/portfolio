import { after } from "next/server";
import { forgetChat, plainSummary, sessionUsage, summarizeChat } from "@/lib/server/agent";
import * as events from "@/lib/server/events";
import { ipHash, verifyChatToken } from "@/lib/server/request";
import { addChat, firstLog, untyped } from "@/lib/server/session";
import { logSession } from "@/lib/server/sheets";
import { allow, allowNearby, envNumber, firstTime, spendDailyBudget } from "@/lib/server/store";
import { endRequest, json } from "@/lib/server/validate";
import { whereAndDevice } from "@/lib/server/visitor";

export const maxDuration = 60;

const SUMMARY_BUDGET = envNumber("DAILY_SUMMARY_BUDGET", 400);
const SUMMARIES_PER_CHAT = 3; // later ends of the same chat get the plain summary

const REASON_LABEL = {
  closed_chat: "Closed chat",
  left_site: "Left site",
  tab_hidden: "Switched away",
  lead_submitted: "Lead submitted",
} as const;

/**
 * Called by the widget (fetch keepalive) when a chat is closed or the visitor leaves.
 * The transcript is summarised; only the summary is kept: in the admin dashboard and the visit's Sheet row.
 */
export async function POST(req: Request) {
  if (!allowNearby(`end:${ipHash(req)}`, 30, 60)) return json({ ok: false, error: "rate_limited" }, 429);
  const parsed = endRequest.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ ok: false }, 400);
  const data = parsed.data;
  if (!data.messages.length) return json({ ok: true, skipped: "empty" }, 202);

  const ip = ipHash(req);
  // A valid token proves the conversation went through /api/chat (bot-protected); without one
  // (quick-answer chips only) we log a plain summary and limit it harder.
  const verified = verifyChatToken(data.sessionId ?? data.conversationId, data.conversationId, data.token);
  const limitOk = verified ? await allow(`end:ip:${ip}`, 20, 600) : await allow(`end:anon:${ip}`, 3, 3600);
  if (!limitOk) return json({ ok: false, error: "rate_limited" }, 429);

  // Each point of a chat is logged once as a pause and once as an end (see firstLog), by the whole chat's count.
  const total = Math.max(data.count ?? 0, data.messages.length);
  const pause = data.reason === "tab_hidden";
  if (!(await firstLog(data.conversationId, total, pause))) {
    // Already logged at this point (by a lead, usually). If the chat is ending here, the agent still forgets it.
    if (!pause && verified) after(() => forgetChat(req, data.conversationId));
    return json({ ok: true, skipped: "duplicate" }, 202);
  }

  const sessionId = data.sessionId ?? data.conversationId;
  after(async () => {
    // A tab switch isn't the end of a chat: it gets the plain summary (how much was said, never what), and the
    // model-written one waits for End chat, leaving the site or a lead — so a visitor who flips tabs doesn't spend
    // the summary quota.
    const useLlm =
      verified &&
      !pause &&
      (await allow(`sum:conv:${data.conversationId}`, SUMMARIES_PER_CHAT, 86_400)) &&
      (await spendDailyBudget(SUMMARY_BUDGET, "budget-summary"));
    const s = useLlm
      ? await summarizeChat(req, sessionId, data.messages, { conversationId: data.conversationId })
      : plainSummary(data.messages, pause ? "Chat paused (switched away). " : verified ? "" : "Quick answers only. ");
    const [chat, usage, firstEnd, contact] = await Promise.all([
      addChat(sessionId, data.conversationId, total, s),
      sessionUsage(req, sessionId),
      firstTime(`chat1:${data.conversationId}`, 86_400), // a chat can end twice (tab switch, then close): count it once
      untyped(sessionId, { visitorName: s.visitorName, email: s.email, company: s.company, role: s.role }),
      // An end with no model summary is still the end: the agent forgets the chat (summarizeChat does it otherwise).
      !useLlm && !pause && verified ? forgetChat(req, data.conversationId) : undefined,
    ]);
    await Promise.all([
      events.record(
        { type: "chat", sid: sessionId, messages: total, intent: s.intent ?? "", topics: s.topics ?? "",
          summary: (s.summary ?? "").slice(0, 400), followUp: (s.followUp ?? "").slice(0, 200), reason: REASON_LABEL[data.reason] },
        { chats: firstEnd ? 1 : 0 },
      ),
      logSession({
        sessionId,
        startedAt: data.startedAt,
        lastSeen: data.endedAt,
        ...whereAndDevice(req),
        ...chat,
        ...usage,
        chatEndReason: REASON_LABEL[data.reason],
        ...contact,
      }),
    ]);
  });

  return json({ ok: true }, 202);
}
