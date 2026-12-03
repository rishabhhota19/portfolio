import { after } from "next/server";
import { sessionUsage } from "@/lib/server/agent";
import * as events from "@/lib/server/events";
import { ipHash, verifyVisitToken } from "@/lib/server/request";
import { logSession } from "@/lib/server/sheets";
import { allow, allowNearby } from "@/lib/server/store";
import { json, visitRequest } from "@/lib/server/validate";
import { countActions, networkOf, returning, sourceOf, whereAndDevice } from "@/lib/server/visitor";
import { BOT_UA } from "@/lib/traffic";

export const maxDuration = 30;

/**
 * The visit beacon: the browser reports pages and clicks when the tab is hidden or closed.
 * Every real visit goes to the admin dashboard (lib/server/events.ts) and, in parallel, gets one row in the
 * Sessions sheet (updated in place), whether or not they chat.
 * It arrives via sendBeacon, which BotID can't sign, so it must carry the token the tab got from /api/visit/start
 * (which BotID did check): known bots are skipped, input is validated, an unsigned beacon writes nothing, and it's
 * rate-limited. It only writes analytics (no LLM spend, no email).
 */
export async function POST(req: Request) {
  if (BOT_UA.test(req.headers.get("user-agent") ?? "")) return json({ ok: true, skipped: "bot" }, 202);

  if (!allowNearby(`visit:${ipHash(req)}`, 60, 60)) return json({ ok: false, error: "rate_limited" }, 429);
  const parsed = visitRequest.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ ok: false }, 400);
  const v = parsed.data;
  if (!verifyVisitToken(v.sessionId, v.token)) return json({ ok: false, error: "unsigned" }, 403);

  if (!(await allow(`visit:ip:${ipHash(req)}`, 120, 3600)) || !(await allow(`visit:s:${v.sessionId}`, 40, 3600))) {
    return json({ ok: false, error: "rate_limited" }, 429);
  }

  after(async () => {
    const chatted = v.actions.includes("chat_question"); // only then is there token usage to read
    const [network, isReturning, usage] = await Promise.all([
      networkOf(req),
      returning(req, v.sessionId),
      chatted ? sessionUsage(req, v.sessionId) : {},
    ]);
    const where = whereAndDevice(req);
    const source = sourceOf(v.referrer, v.utm);
    await Promise.all([
      events.visit({
        sessionId: v.sessionId,
        activeSeconds: v.activeSeconds,
        entry: v.pages[0] ?? "",
        source,
        city: where.city,
        country: where.country,
        device: where.device,
        network,
        returning: isReturning === "Yes",
      }),
      logSession({
      sessionId: v.sessionId,
      startedAt: v.startedAt,
      lastSeen: new Date().toISOString(),
      timeOnSite: `${Math.floor(v.activeSeconds / 60)}m ${v.activeSeconds % 60}s`,
      pageCount: v.pages.length,
      pages: v.pages.join(" → "),
      entryPage: v.pages[0] ?? "",
      exitPage: v.pages[v.pages.length - 1] ?? "",
      source,
      referrer: v.referrer,
      utm: v.utm,
      returning: isReturning,
      actions: countActions(v.actions),
      ...where,
      timezone: where.timezone || v.timezone,
      network,
      screen: v.screen,
      language: v.language,
      ...usage,
      }),
    ]);
  });

  return json({ ok: true }, 202);
}
