import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { approve, decline, istLabel, pending, RULES } from "@/lib/server/calendar";
import { ipHash, verifyDecision } from "@/lib/server/request";
import { sendDeclineNote } from "@/lib/server/sheets";
import { allow, store } from "@/lib/server/store";
import { json } from "@/lib/server/validate";

export const maxDuration = 30;

const body = z.object({ id: z.string().regex(/^[a-v0-9]{5,64}$/), a: z.enum(["approve", "decline", "look"]), t: z.string().max(100) });

/**
 * Rishabh's answer to a call request, from the links in his email (app/book/decide). A link's signature is the
 * permission, for either answer. "look" only reads the request, so the page can show who and when before he decides.
 */
export async function POST(req: Request) {
  if (!(await allow(`book:decide:ip:${ipHash(req)}`, 30, 3600))) return json({ ok: false, error: "rate_limited", message: "Too many tries in a row. Wait a few minutes, then try again." }, 429);
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ ok: false, error: "forbidden", message: "This link isn't complete. Open it again from the email." }, 400);
  const { id, a, t } = parsed.data;
  // Either link opens the page, and the page offers both answers: both links came in the same email, to him.
  if (!verifyDecision(id, "approve", t) && !verifyDecision(id, "decline", t)) {
    return json({ ok: false, error: "forbidden", message: "This link isn't valid." }, 403);
  }

  try {
    const request = await pending(id);
    if (!request) {
      const message = `This request was already decided, lapsed after ${RULES.holdHours} hours without an answer, or was removed from your calendar.`;
      return json({ ok: false, error: "gone", message }, 410);
    }
    const when = istLabel(request.start);
    if (request.late) {
      const message = `That time has passed (${when}), so the request was taken off your calendar. You can write to ${request.name} at ${request.email}.`;
      return json({ ok: false, error: "gone", message }, 410);
    }
    const view = { name: request.name, company: request.company, email: request.email, topic: request.topic, when };
    if (a === "look") return json({ ok: true, request: view });

    if (a === "approve") {
      const { meet } = await approve(request);
      return json({ ok: true, done: "approved", request: view, meet });
    }
    await decline(id);
    await store.set("book:slots", "", 1); // the slot is open again
    // The note's words are fixed in the Sheet's script (integrations/google-sheets/Code.gs): the site sends only who,
    // which booking and the slot's start time (the script writes it out in India time), and a first name the script
    // wouldn't take becomes "there".
    const name = request.name.split(" ")[0] ?? "";
    const first = /^[^\s@<>/\\:.]{1,40}$/.test(name) ? name : "there";
    const mailed = await sendDeclineNote({ booking: id, to: request.email, first, start: request.start });
    return json({ ok: true, done: "declined", request: view, mailed });
  } catch (err) {
    Sentry.captureException(err);
    return json({ ok: false, error: "unavailable", message: "Google Calendar didn't answer. Try again in a minute." }, 503);
  }
}
