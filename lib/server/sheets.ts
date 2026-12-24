import "server-only";
import { createHmac } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import { store } from "@/lib/server/store";

// One row per visit in the "Sessions" tab of a Google Sheet, written through a small Apps Script web app
// (integrations/google-sheets/Code.gs). The script upserts by session ID and never overwrites a filled cell
// with an empty one, so the visit beacon, chat summaries and a lead submission all land in the same row.
export type SessionRow = {
  sessionId: string;
  // the visit
  startedAt?: string;
  lastSeen?: string;
  timeOnSite?: string;
  pageCount?: number;
  pages?: string;
  entryPage?: string;
  exitPage?: string;
  source?: string;
  referrer?: string;
  utm?: string;
  returning?: string;
  actions?: string;
  // where (city-level) and network
  ip?: string;
  ipHash?: string;
  city?: string;
  region?: string;
  country?: string;
  timezone?: string;
  network?: string;
  // device
  device?: string;
  os?: string;
  browser?: string;
  screen?: string;
  language?: string;
  // the chat (empty if they didn't chat)
  chats?: number;
  messages?: number;
  tokensIn?: number;
  tokensOut?: number;
  tokensTotal?: number;
  llmCalls?: number;
  models?: string;
  switches?: number;
  avgLatency?: number;
  summaryTokens?: number;
  intent?: string;
  topics?: string;
  summary?: string;
  followUp?: string;
  chatEndReason?: string;
  // the lead: what the visitor typed into "Share your details" or the booking card; on a chat's end with neither,
  // what the chat's AI summary picked out if they named themselves in it (the privacy page says so)
  leadShared?: "Yes";
  visitorName?: string;
  email?: string;
  phone?: string;
  company?: string;
  role?: string;
  recruiterNote?: string;
};

/** `tries`: how often the script has already failed to email this row (notify). */
type Item = { row: SessionRow; notify: boolean; tries?: number };

/** Apps Script writes values the way typed input is read: "=…" would become a live formula (visitor text can't be
 * trusted) and a digits-only phone a number that loses its "+" or leading 0. A leading apostrophe keeps them as text
 * (Sheets hides it). */
function asText(row: SessionRow): SessionRow {
  const safe = Object.entries(row).map(([k, v]) => [k, typeof v === "string" && /^[=+\-@]/.test(v) ? `'${v}` : v]);
  const out = Object.fromEntries(safe) as SessionRow;
  if (out.phone && /^[\d]+$/.test(out.phone)) out.phone = `'${out.phone}`;
  return out;
}
const RETRY = "sheet:retry"; // writes that failed (Sheet busy or down), sent again as one batch
const MAIL_TRIES = 5;

/** Writes the rows. False when they were not written; else the visits whose row was written but not emailed. */
async function send(items: Item[]): Promise<false | Set<string>> {
  const url = process.env.GOOGLE_SHEETS_WEBHOOK_URL!;
  try {
    // Apps Script answers POSTs with a 302 to the result; fetch follows it.
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ secret: process.env.GOOGLE_SHEETS_SECRET, items }),
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (res.ok && text.includes('"ok":true')) {
      try {
        return new Set((JSON.parse(text) as { unmailed?: string[] }).unmailed ?? []);
      } catch {
        return new Set(); // the rows are in: a script from before it reported this
      }
    }
    console.error("[sheets] logging failed:", res.status, text.slice(0, 300));
  } catch (err) {
    console.error("[sheets] logging error:", err);
  }
  return false;
}

/** Queues a row for the next write that works. Without the raw IP, which never sits in Upstash: the retried row has the
 * hashed IP. The phone number is left out too, because it already reached Rishabh in the lead's own email; only a row
 * that is itself that email (notify) keeps it, or it would be lost. Each queued row lives two days at most
 * (store.push), as the privacy page says. */
async function queue({ row, notify, tries }: Item) {
  const kept: SessionRow = { ...row, ip: undefined, phone: notify ? row.phone : undefined }; // JSON leaves undefined out
  await store.push(RETRY, JSON.stringify({ row: kept, notify, tries } satisfies Item), 2 * 86_400);
}

/** Rows that are in the Sheet but whose email the script could not send: only those are tried again, a few times. */
async function requeueUnmailed(items: Item[], unmailed: Set<string>) {
  for (const it of items) {
    if (!it.notify || !unmailed.has(it.row.sessionId)) continue;
    const tries = (it.tries ?? 0) + 1;
    if (tries < MAIL_TRIES) await queue({ ...it, tries });
    else Sentry.captureMessage("A lead's email could not be sent: it is in the Sheet only", "error");
  }
}

/** An email to Rishabh: plain text, from his own Gmail via the Sheet's script. */
export type Mail = { subject: string; body: string; replyTo?: string };
/** The fixed note that declines a call request (its words live in Code.gs): to the address the booking was made with.
 * `start` is the slot's start as an ISO time; the script writes it out in India time, so its format is set in one place. */
export type DeclineNote = { booking: string; to: string; first: string; start: string };

/** Emails go through the Sheet's script (integrations/google-sheets/Code.gs) with their own secret, which is never
 * sent: the message is signed with it, and carries the time, so the script refuses a copy that was altered or replayed. */
async function postMail(message: Mail | { decline: DeclineNote }) {
  const url = process.env.GOOGLE_SHEETS_WEBHOOK_URL;
  const secret = process.env.GOOGLE_SHEETS_MAIL_SECRET;
  if (!url || !secret) return false;
  const mail = JSON.stringify({ at: Date.now(), ...message });
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ mail, sig: createHmac("sha256", secret).update(mail).digest("hex") }),
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (res.ok && text.includes('"mailed":1')) return true;
    console.error("[sheets] mail failed:", res.status, text.slice(0, 200));
  } catch (err) {
    console.error("[sheets] mail error:", err);
  }
  return false;
}

export const mailOwner = (mail: Mail) => postMail(mail);
export const sendDeclineNote = (note: DeclineNote) => postMail({ decline: note });

/**
 * Upserts a visit's row. If the Sheet is busy (Apps Script runs one write at a time and at most 30 at once),
 * the row is queued and sent with the next successful write — so a burst of visitors loses nothing.
 * notify: also have the script email the row to you: the fallback when the alert's own email could not go.
 */
export async function logSession(row: SessionRow, { notify = false } = {}) {
  if (!process.env.GOOGLE_SHEETS_WEBHOOK_URL || !process.env.GOOGLE_SHEETS_SECRET) {
    console.info("[sheets] GOOGLE_SHEETS_WEBHOOK_URL / GOOGLE_SHEETS_SECRET not set — row not logged:", row.sessionId);
    return false;
  }
  row = asText(row);
  // This row goes first, on its own: a bad row in the queue must never hold it back.
  const unmailed = await send([{ row, notify }]);
  if (!unmailed) {
    await queue({ row, notify });
    Sentry.captureMessage("Google Sheets write failed — queued for retry", "warning");
    return false;
  }
  // The Sheet is answering again: send what failed earlier, and only then take it off the queue, so nothing is lost if
  // this function is stopped half way. What waited is older than this row, and the last write of a cell stands: so this
  // row is written once more after them (without its email), or an old report of the same visit would undo it.
  const backlog = await store.peek(RETRY, 50);
  if (backlog.length) {
    const older = backlog.map((item) => JSON.parse(item) as Item);
    const again = await send([...older, { row, notify: false }]);
    if (again) {
      await store.remove(RETRY, backlog);
      await requeueUnmailed(older, again);
    } else await queue({ row, notify: false });
  }
  await requeueUnmailed([{ row, notify }], unmailed);
  return true;
}
