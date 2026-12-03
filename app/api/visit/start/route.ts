import { isBot } from "@/lib/server/bot";
import { ipHash, visitToken } from "@/lib/server/request";
import { allow, allowNearby } from "@/lib/server/store";
import { json, visitStart } from "@/lib/server/validate";

/**
 * A visit's token, once per browser tab (lib/visit.ts). This request is a fetch the page makes, so BotID can check it
 * (instrumentation-client.ts); the visit beacon and the heartbeats then carry the token, and /api/visit, /api/visit/live
 * and the analytics Worker write nothing without it. A script can't make up analytics rows without passing here.
 */
export async function POST(req: Request) {
  if (await isBot()) return json({ ok: false, error: "forbidden" }, 403);
  const ip = ipHash(req);
  if (!allowNearby(`visit-start:${ip}`, 20, 60) || !(await allow(`visit:start:${ip}`, 60, 3600))) {
    return json({ ok: false, error: "rate_limited" }, 429);
  }
  const parsed = visitStart.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ ok: false }, 400);
  return json({ ok: true, token: visitToken(parsed.data.sessionId) });
}
