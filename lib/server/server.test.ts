/**
 * Booking, leads and the Sheet, offline (npm test): the real routes against a fake Google Calendar, and the real Apps
 * Script (integrations/google-sheets/Code.gs) against a fake Sheet. Nothing here reaches the network.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import vm from "node:vm";

Object.assign(process.env, {
  GOOGLE_CALENDAR_CLIENT_ID: "id", GOOGLE_CALENDAR_CLIENT_SECRET: "s", GOOGLE_CALENDAR_REFRESH_TOKEN: "r",
  GOOGLE_SHEETS_WEBHOOK_URL: "https://sheet.test/exec", GOOGLE_SHEETS_SECRET: "sheet-secret", AGENT_URL: "https://agent.test",
});

// after() needs a running Next server: here its work is collected, and drain() runs it.
const later: (() => unknown)[] = [];
// eslint-disable-next-line @typescript-eslint/no-require-imports
require("next/server").after = (work: () => unknown) => later.push(work);
const drain = async () => {
  while (later.length) await later.shift()!();
};

// ── the fakes ───────────────────────────────────────────────────────────────

type Event = { id: string; status: string; created: string; start: { dateTime: string }; end: { dateTime: string }; extendedProperties: { private: Record<string, string> } };
const google = { events: new Map<string, Event>(), down: 0, loseReplyOnce: false, patched: 0, busyErrors: false };
const agent = { slow: false, summary: {} as object };
const sheet = { down: false, rows: new Map<string, unknown[]>(), mails: [] as string[], noMailFor: "" };

/** The Sheet's cells behave as Google's do: a leading apostrophe marks text and is not part of the value read back, and
 * text that starts with "=" or "+" and carries no mark becomes a formula or a number. */
const typed = (v: unknown) =>
  typeof v !== "string" ? v : v.startsWith("'") ? { text: v.slice(1) } : /^=/.test(v) ? { formula: v } : /^\+?\d+$/.test(v) ? Number(v) : { text: v };
const shown = (c: unknown) => (c && typeof c === "object" && !(c instanceof Date) ? ((c as { text?: string }).text ?? "#FORMULA") : (c ?? ""));

const grid: unknown[][] = [];
const range = (r: number, c: number, h = 1, w = 1) => {
  const self: Record<string, unknown> = {
    getValues: () => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => shown(grid[r - 1 + i]?.[c - 1 + j]))),
    getValue: () => shown(grid[r - 1]?.[c - 1]),
    setValues: (rows: unknown[][]) => {
      rows.forEach((row, i) => row.forEach((v, j) => ((grid[r - 1 + i] ??= [])[c - 1 + j] = typed(v))));
      return self;
    },
    createTextFinder: (id: string) => ({
      matchEntireCell: () => ({ findNext: () => { const at = grid.findIndex((row, i) => i > 0 && shown(row[0]) === id); return at < 0 ? null : { getRow: () => at + 1 }; } }),
    }),
  };
  for (const look of ["setFontWeight", "setBackground", "setFontColor", "setWrap", "setVerticalAlignment", "setNumberFormat"]) self[look] = () => self;
  return self;
};
const props = new Map([["SHARED_SECRET", "sheet-secret"]]);
const tab = { getRange: range, getLastRow: () => grid.length, getLastColumn: () => grid[0].length, deleteColumn: () => {}, insertRowBefore: (r: number) => grid.splice(r - 1, 0, []) };
const script = vm.createContext({
  Date, JSON, Object, String, Number, Math, isNaN,
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => tab, getUrl: () => "sheet" }) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => props.get(k) ?? null, setProperty: (k: string, v: string) => props.set(k, v) }) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  Session: { getEffectiveUser: () => ({ getEmail: () => "owner@example.com" }) },
  MailApp: { sendEmail: (m: { subject: string }) => { if (sheet.noMailFor && m.subject.includes(sheet.noMailFor)) throw new Error("no mail"); sheet.mails.push(m.subject); } },
  ContentService: { MimeType: { JSON: "json" }, createTextOutput: (t: string) => ({ setMimeType: () => t }) },
});
vm.runInContext(readFileSync("integrations/google-sheets/Code.gs", "utf8"), script);
const COLUMNS = vm.runInContext("COLUMNS", script) as [string, string][];
const cell = (visit: string, key: string) => grid.find((row, i) => i > 0 && shown(row[0]) === visit)?.[COLUMNS.findIndex((c) => c[1] === key)];

const reply = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = new URL(String(input));
  const body = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : {};
  if (url.host === "sheet.test") {
    if (sheet.down) return new Response("busy", { status: 500 });
    return new Response(vm.runInContext("doPost", script)({ postData: { contents: init.body } }) as string);
  }
  if (url.host === "agent.test") {
    if (agent.slow) return new Promise((_, no) => init.signal?.addEventListener("abort", () => no(init.signal!.reason)));
    return reply(url.pathname.endsWith("summarize") ? agent.summary : {});
  }
  if (url.host === "oauth2.googleapis.com") return reply({ access_token: "t", expires_in: 3600 });
  if (url.host !== "www.googleapis.com") throw new Error(`the test reached ${url.host}`);
  if (google.down) return reply({}, google.down);
  if (url.pathname.endsWith("/freeBusy")) {
    const spans = [...google.events.values()].filter((e) => e.status !== "cancelled").map((e) => ({ start: e.start.dateTime, end: e.end.dateTime }));
    return reply({ calendars: { primary: google.busyErrors ? { busy: [], errors: [{ reason: "backendError" }] } : { busy: spans } } });
  }
  const id = /\/events\/(.+)$/.exec(url.pathname)?.[1];
  if (!id && init.method !== "POST") {
    const from = Date.parse(url.searchParams.get("timeMin")!);
    return reply({ items: [...google.events.values()].filter((e) => e.status !== "cancelled" && Date.parse(e.end.dateTime) > from) });
  }
  if (!id) {
    google.events.set(body.id, { ...body, created: new Date().toISOString() });
    if (google.loseReplyOnce) { google.loseReplyOnce = false; return reply({}, 503); }
    return reply(body);
  }
  const event = google.events.get(id);
  if (!event) return reply({}, 404);
  if (init.method === "DELETE") return event.status === "cancelled" ? reply({}, 410) : ((event.status = "cancelled"), reply(null, 204));
  if (init.method === "PATCH") { google.patched++; Object.assign(event, body); return reply({ ...event, hangoutLink: "https://meet.test/x" }); }
  return reply(event);
}) as typeof fetch;

// ── helpers ─────────────────────────────────────────────────────────────────

const HOUR = 3600_000;
let caller = 0; // each test comes from its own network, so one test's limits never touch the next
beforeEach(async () => {
  await drain();
  google.events.clear();
  Object.assign(google, { down: 0, loseReplyOnce: false, patched: 0, busyErrors: false });
  Object.assign(agent, { slow: false, summary: {} });
  Object.assign(sheet, { down: false, noMailFor: "" });
  sheet.mails.length = 0;
  grid.length = 0;
  grid.push(COLUMNS.map((c) => c[0]));
  caller++;
});
const ask = (path: string, body: object) =>
  new Request(`https://site.test${path}`, { method: "POST", headers: { "x-forwarded-for": `127.0.0.${caller}`, "content-type": "application/json" }, body: JSON.stringify(body) });

async function routes() {
  const [book, decide, lead, end, calendar, request, store, sheets, events] = await Promise.all([
    import("../../app/api/book/route"), import("../../app/api/book/decide/route"), import("../../app/api/lead/route"), import("../../app/api/chat/end/route"),
    import("./calendar"), import("./request"), import("./store"), import("./sheets"), import("./events"),
  ]);
  return { book, decide, lead, end, calendar, request, store, sheets, events };
}
const freeSlots = async () => (await (await routes()).calendar.openSlots()).flatMap((d) => d.slots);
const person = { name: "Asha Rao", email: "asha@example.com", topic: "A role in your team" };
const hold = (id: string, startsIn: number, madeAgo: number, state = "pending") =>
  google.events.set(id, {
    id, status: "tentative", created: new Date(Date.now() - madeAgo * HOUR).toISOString(),
    start: { dateTime: new Date(Date.now() + startsIn * HOUR).toISOString() }, end: { dateTime: new Date(Date.now() + (startsIn + 0.5) * HOUR).toISOString() },
    extendedProperties: { private: { source: "portfolio", state, name: "Asha Rao", email: "asha@example.com" } },
  });
const live = (id: string) => google.events.get(id)!.status !== "cancelled";
const ID = "rh0123456789abcdef";

// ── the decision page ───────────────────────────────────────────────────────

test("either link from the email gives either answer; a made-up one gives none", async () => {
  const { decide, request } = await routes();
  for (const link of ["approve", "decline"] as const)
    for (const a of ["approve", "decline"] as const) {
      hold(ID, 30, 1);
      const res = await decide.POST(ask("/api/book/decide", { id: ID, a, t: request.decisionToken(ID, link) }));
      assert.equal(res.status, 200, `${a} from the ${link} link`);
      await drain();
    }
  hold(ID, 30, 1);
  assert.equal((await decide.POST(ask("/api/book/decide", { id: ID, a: "approve", t: "forged" }))).status, 403);
});

test("Google being down is never reported as a request that is gone", async () => {
  const { decide, request } = await routes();
  const t = request.decisionToken(ID, "approve");
  hold(ID, 30, 1);
  google.down = 503;
  assert.equal((await decide.POST(ask("/api/book/decide", { id: ID, a: "look", t }))).status, 503);
  google.down = 0;
  assert.equal((await decide.POST(ask("/api/book/decide", { id: ID, a: "look", t }))).status, 200);
  google.events.clear();
  assert.equal((await decide.POST(ask("/api/book/decide", { id: ID, a: "look", t }))).status, 410);
});

test("a call whose time has passed can't be approved, and he is told who asked", async () => {
  const { decide, request } = await routes();
  hold(ID, -1, 5);
  const res = await decide.POST(ask("/api/book/decide", { id: ID, a: "approve", t: request.decisionToken(ID, "approve") }));
  assert.equal(res.status, 410);
  assert.match((await res.json()).message, /passed.*asha@example\.com/);
  assert.equal(google.patched, 0);
  assert.equal(live(ID), false);
});

test("unanswered holds go once their time is past; approved calls stay", async () => {
  hold("old", -40, 60);
  hold("met", -40, 60, "approved");
  hold("soon", 30, 1);
  await freeSlots();
  assert.deepEqual([live("old"), live("met"), live("soon")], [false, true, true]);
});

// ── booking ─────────────────────────────────────────────────────────────────

test("a calendar Google could not read is not a free calendar", async () => {
  google.busyErrors = true;
  await assert.rejects(freeSlots, /could not read/);
});

test("after a Google error the same time can be asked for again, and a lost reply leaves nothing behind", async () => {
  const { book } = await routes();
  const [start] = await freeSlots();
  google.loseReplyOnce = true;
  assert.equal((await book.POST(ask("/api/book", { ...person, start }))).status, 503);
  assert.equal([...google.events.values()].filter((e) => e.status !== "cancelled").length, 0);
  assert.equal((await book.POST(ask("/api/book", { ...person, start }))).status, 200);
});

test("two spellings of one moment are one slot, and the loser doesn't free the winner's hold", async () => {
  const { book } = await routes();
  const start = (await freeSlots()).at(-1)!;
  const short = start.replace(".000Z", "Z");
  const both = await Promise.all([start, short].map((s) => book.POST(ask("/api/book", { ...person, start: s }))));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await book.POST(ask("/api/book", { ...person, start }))).status, 409);
});

test("only booked requests count against a network's three a day", async () => {
  const { book } = await routes();
  const slots = await freeSlots();
  google.down = 503;
  for (let i = 0; i < 3; i++) assert.equal((await book.POST(ask("/api/book", { ...person, start: slots[2] }))).status, 503);
  google.down = 0;
  for (const i of [4, 10, 16]) assert.equal((await book.POST(ask("/api/book", { ...person, start: slots[i] }))).status, 200, `slot ${i}`);
  assert.equal((await book.POST(ask("/api/book", { ...person, start: slots[22] }))).status, 429);
});

test("a booking from the site's own buttons lands on the visit's row, and a later beacon leaves it alone", async () => {
  const { book, sheets } = await routes();
  const visit = "6f0b1f0e-8d5a-4a3c-9f55-0b8b8f0f4f11";
  const start = (await freeSlots())[30];
  assert.equal((await book.POST(ask("/api/book", { ...person, start, sessionId: visit, topic: "=1+1" }))).status, 200);
  await drain();
  await sheets.logSession({ sessionId: visit, city: "Pune" });
  assert.equal(shown(cell(visit, "visitorName")), "Asha Rao");
  assert.equal(shown(cell(visit, "city")), "Pune");
  assert.match(String(shown(cell(visit, "recruiterNote"))), /Topic: =1\+1/);
});

// ── the Sheet ───────────────────────────────────────────────────────────────

test("text a visitor typed stays text when its row is written again", async () => {
  const { sheets } = await routes();
  await sheets.logSession({ sessionId: "v1", startedAt: "2026-12-24T05:00:00.000Z", recruiterNote: "=HYPERLINK(1)", phone: "+919876500000" });
  await sheets.logSession({ sessionId: "v1", startedAt: "2026-12-24T06:00:00.000Z", city: "Pune" });
  assert.deepEqual([cell("v1", "recruiterNote"), cell("v1", "phone")], [{ text: "=HYPERLINK(1)" }, { text: "+919876500000" }]);
  assert.equal((cell("v1", "startedAt") as Date).toISOString(), "2026-12-24T05:00:00.000Z", "the earliest start is kept");
});

test("a row that waited never overwrites a newer one", async () => {
  const { sheets } = await routes();
  sheet.down = true;
  await sheets.logSession({ sessionId: "v2", pageCount: 1, chatEndReason: "old" });
  sheet.down = false;
  await sheets.logSession({ sessionId: "v2", pageCount: 5 });
  assert.equal(cell("v2", "pageCount"), 5);
  assert.equal(shown(cell("v2", "chatEndReason")), "old", "what only the old one had is still added");
});

test("one email that can't be sent holds back nothing and repeats nothing", async () => {
  const { sheets, store } = await routes();
  sheet.down = true;
  await sheets.logSession({ sessionId: "a", visitorName: "Good" }, { notify: true });
  await sheets.logSession({ sessionId: "b", visitorName: "Bad" }, { notify: true });
  sheet.down = false;
  sheet.noMailFor = "Bad";
  for (let i = 0; i < 4; i++) await sheets.logSession({ sessionId: "c", pageCount: i });
  assert.equal(sheet.mails.filter((m) => m.includes("Good")).length, 1);
  assert.deepEqual((await store.store.peek("sheet:retry", 50)).map((x) => JSON.parse(x).row.sessionId), ["b"]);
  sheet.noMailFor = "";
  await sheets.logSession({ sessionId: "c", pageCount: 9 });
  assert.equal(sheet.mails.filter((m) => m.includes("Bad")).length, 1);
  assert.equal((await store.store.peek("sheet:retry", 50)).length, 0);
});

// ── leads ───────────────────────────────────────────────────────────────────

const chat = (visit: string) => ({
  sessionId: visit, conversationId: visit, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), page: "/",
  messages: [{ role: "user", content: "Is he open to work?" }, { role: "assistant", content: "Yes." }],
});

test("a lead is on the dashboard before any model, email or Sheet call has answered", async () => {
  const { lead, events, request } = await routes();
  const visit = "7f0b1f0e-8d5a-4a3c-9f55-0b8b8f0f4f11";
  agent.slow = true;
  const contact = { name: person.name, email: person.email };
  const body = { ...chat(visit), reason: "lead_submitted", token: request.issueChatToken(visit, visit), lead: contact };
  assert.equal((await lead.POST(ask("/api/lead", body))).status, 200);
  const work = later.shift()!();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await events.snapshot()).leads[0]?.sid, visit);
  agent.slow = false;
  void work; // the summary call is still waiting for its limit; the lead didn't
});

test("what a visitor typed about themselves beats what a model read in their chat", async () => {
  const { lead, end, request, sheets } = await routes();
  const visit = "8f0b1f0e-8d5a-4a3c-9f55-0b8b8f0f4f11";
  const token = request.issueChatToken(visit, visit);
  const contact = { name: person.name, email: person.email };
  await lead.POST(ask("/api/lead", { ...chat(visit), reason: "lead_submitted", token, lead: contact }));
  await drain();
  agent.summary = { summary: "Asked about work.", visitorName: "Ash", email: "wrong@example.com", company: "Acme" };
  const later2 = { ...chat(visit), reason: "closed_chat", token };
  later2.messages = [...later2.messages, { role: "user", content: "Thanks" }];
  await end.POST(ask("/api/chat/end", later2));
  await drain();
  assert.ok(sheets);
  assert.deepEqual(["visitorName", "email", "company"].map((k) => shown(cell(visit, k))), ["Asha Rao", "asha@example.com", "Acme"]);
});

// ── the chat's stream ───────────────────────────────────────────────────────

test("a stream says how it ended: whole, stopped by the visitor, or broken off", async () => {
  const { ABORTED, BROKEN, splitMeta } = await import("./agent");
  const bytes = (s: string) => new TextEncoder().encode(s);
  const run = (after: (c: ReadableStreamDefaultController<Uint8Array>) => void, stop = new AbortController()) => {
    let step = 0;
    const body = new ReadableStream<Uint8Array>({ pull: (c) => { if (step++) after(c); else c.enqueue(bytes('{"type":"text"}\n')); } });
    const { stream, meta } = splitMeta(body, stop.signal);
    return { text: new Response(stream).text().catch(() => "cut"), meta, stop };
  };
  let sent = false;
  const whole = run((c) => { if (sent) c.close(); else { sent = true; c.enqueue(bytes('{"type":"meta","intent":"question"}\n')); } });
  assert.equal(await whole.text, '{"type":"text"}\n');
  assert.equal(((await whole.meta) as { intent: string }).intent, "question");
  assert.equal(await run((c) => c.error(new Error("gone"))).meta, BROKEN);
  const left = run(() => {});
  left.stop.abort();
  assert.equal(await left.meta, ABORTED);
});
