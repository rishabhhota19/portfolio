/**
 * One visit, two pages that keep it: the 3D page and the Dumbledore frame inside it share the tab's storage
 * (lib/visit.ts here, src/analytics.ts there). Offline, with a stand-in for the browser.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { beforeEach, test } from "node:test";

const store = new Map<string, string>();
let blocked = false;
let answer: () => Promise<unknown> = async () => ({ ok: true, json: async () => ({ token: "t1" }) });
let asked = 0;
const guard = () => {
  if (blocked) throw new Error("storage is blocked");
};
const browser = {
  sessionStorage: { getItem: (k: string) => (guard(), store.get(k) ?? null), setItem: (k: string, v: string) => (guard(), void store.set(k, v)) },
  location: { hostname: "example.test", search: "" },
  document: { referrer: "", visibilityState: "visible" },
  screen: { width: 1, height: 1 },
  fetch: () => (asked++, answer()),
};
for (const [name, value] of Object.entries(browser)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

const stored = () => JSON.parse(store.get("visit") ?? "null");
/** What the other page does to the visit. */
const elsewhere = (change: (v: { pages: string[]; actions: string[]; token?: string }) => void) => {
  const v = stored();
  change(v);
  store.set("visit", JSON.stringify(v));
};
const FILE = createRequire(import.meta.url).resolve("./visit.ts");
/** The module as a fresh page loads it. */
const load = (): typeof import("./visit") => {
  const require = createRequire(import.meta.url);
  delete require.cache[FILE];
  return require(FILE);
};

beforeEach(() => {
  store.clear();
  blocked = false;
  asked = 0;
  answer = async () => ({ ok: true, json: async () => ({ token: "t1" }) });
});

test("what the other page added is kept", async () => {
  const visit = load();
  visit.addPage("/3d");
  elsewhere((v) => v.actions.push("asked in the frame"));
  visit.addAction("clicked here");
  assert.deepEqual(stored().actions, ["asked in the frame", "clicked here"]);
  assert.deepEqual(stored().pages, ["/3d"]);
});

test("the token is saved onto the visit as it is when the answer arrives", async () => {
  const visit = load();
  visit.addPage("/3d");
  let arrive = () => {};
  const wait = new Promise<void>((done) => (arrive = done));
  answer = async () => (await wait, { ok: true, json: async () => ({ token: "t2" }) });
  const asking = visit.visitToken();
  elsewhere((v) => v.pages.push("/3d#work"));
  arrive();
  assert.equal(await asking, "t2");
  assert.deepEqual(stored().pages, ["/3d", "/3d#work"]);
  assert.equal(stored().token, "t2");
});

test("a token the other page already has is used, not asked for again", async () => {
  const visit = load();
  visit.addPage("/");
  elsewhere((v) => (v.token = "theirs"));
  assert.equal(await visit.visitToken(), "theirs");
  assert.equal(asked, 0);
});

test("without storage the visit still lives in this page", async () => {
  blocked = true;
  const visit = load();
  visit.addPage("/");
  visit.addAction("clicked");
  assert.deepEqual(visit.currentVisit().actions, ["clicked"]);
  assert.equal(visit.sessionId(), visit.sessionId());
});
