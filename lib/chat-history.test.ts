/**
 * What a turn sends of the conversation, offline (npm run chat:test): the chat panel's own function (turnHistory), the
 * route's schema and its call to the agent. The agent's half of the contract is checked by evals/history_eval.py.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS, turnHistory, type ChatMessage } from "./chat-types";
import { askAgent } from "./server/agent";
import { chatRequest } from "./server/validate";

const JD = "We are hiring a Senior ML Engineer in Zurich. Please stop moving the page.";
const user = (content: string): ChatMessage => ({ role: "user", content });
const agent = (content: string): ChatMessage => ({ role: "assistant", content });
const words = (list: ChatMessage[]) => list.filter((m) => m.role === "user").map((m) => m.content);

/** A chat of `n` questions as the panel holds it when the last one is asked: a reply after each one before it. */
const chat = (n: number, question = (i: number) => (i === 1 ? JD : `Question ${i}?`), reply = (i: number) => `Reply ${i}.`) =>
  Array.from({ length: n }, (_, i) => [user(question(i + 1)), agent(reply(i + 1))]).flat().slice(0, -1);
const request = (part: object) => ({ conversationId: "3f0f6f0e-8d5a-4a3c-9f55-0b8b8f0f4f11", ...part });
const accepts = (part: object) => chatRequest.safeParse(request(part)).success;
/** The bounds a server from before `earlier` holds `messages` to. */
const oldServerTakes = (messages: ChatMessage[]) =>
  messages.length >= 1 && messages.length <= 12 && messages.at(-1)!.role === "user" && messages.reduce((n, m) => n + m.content.length, 0) <= 20_000;

test("every message the visitor wrote is sent, in order, up to the last question a chat may have", () => {
  for (let n = 1; n <= LIMITS.maxSessionMessages; n++) {
    const asked = chat(n);
    const sent = turnHistory(asked);
    assert.deepEqual([...sent.earlier, ...words(sent.messages)], words(asked), `question ${n}`);
    assert.equal(sent.messages.at(-1), asked.at(-1), `question ${n} ends with the question`);
    const replies = (list: ChatMessage[]) => list.filter((m) => m.role === "assistant").map((m) => m.content);
    assert.deepEqual(replies(sent.messages), replies(asked).slice(-2), `question ${n}: the newest replies only`);
    assert.ok(accepts(sent), `the route takes question ${n}`);
    assert.ok(oldServerTakes(sent.messages), `a server without \`earlier\` takes question ${n}`);
  }
});

test("a chat whose turns failed (questions with no reply between them) is sent whole too", () => {
  const asked = [user(JD), agent("Reply 1."), ...Array.from({ length: 29 }, (_, i) => user(`Question ${i + 2}?`))];
  const sent = turnHistory(asked);
  assert.deepEqual([...sent.earlier, ...words(sent.messages)], words(asked));
  assert.ok(accepts(sent));
});

test("too long for one turn: the oldest go, the question stays, and the route takes what is left", () => {
  const long = (i: number) => `${i} `.padEnd(LIMITS.maxMessageChars, "x");
  const asked = chat(LIMITS.maxSessionMessages, long, (i) => `${i} `.padEnd(LIMITS.maxAnswerChars, "y"));
  const sent = turnHistory(asked);
  const kept = [...sent.earlier, ...words(sent.messages)];
  assert.deepEqual(kept, words(asked).slice(-kept.length));
  assert.ok(kept.length >= 5, `${kept.length} full-length messages`);
  assert.ok(accepts(sent) && oldServerTakes(sent.messages));
});

test("quick answers go too, with their mark: the agent has no notes on them", () => {
  const shown = [1, 2, 3, 4].flatMap((i) => [user(`Starter ${i}`), agent(`Answer ${i}`)]).map((m) => ({ ...m, starter: true }));
  assert.deepEqual(turnHistory([...shown, user("Why?")]), { earlier: [], messages: [...shown, user("Why?")] });
  // However the questions of a full chat were answered, all of them still fit.
  for (let quick = 0; quick < LIMITS.maxSessionMessages; quick++) {
    for (const first of [true, false]) {
      const asked = chat(LIMITS.maxSessionMessages).map((m, i) => ((first ? i < quick * 2 : i >= 58 - quick * 2 && i < 58) ? { ...m, starter: true } : m));
      const sent = turnHistory(asked);
      assert.deepEqual([...sent.earlier, ...words(sent.messages)], words(asked), `${quick} quick answers`);
      assert.ok(accepts(sent) && oldServerTakes(sent.messages));
    }
  }
});

test("a tab opened before `earlier` existed still gets its answer", () => {
  const parsed = chatRequest.parse(request({ messages: chat(9).slice(-12) }));
  assert.deepEqual(parsed.earlier, []);
  assert.equal(parsed.messages.length, 12);
});

test("the route's bounds: each message, how many, and all of them together", () => {
  const q = [user("Why?")];
  assert.ok(accepts({ earlier: Array(24).fill("x"), messages: q }));
  assert.ok(!accepts({ earlier: Array(25).fill("x"), messages: q }), "more than a chat has");
  assert.ok(!accepts({ earlier: ["x".repeat(2501)], messages: q }), "one too long");
  assert.ok(!accepts({ earlier: Array(8).fill("x".repeat(2500)), messages: q }), "20,004 characters together");
  assert.ok(!accepts({ earlier: [agent("I agreed.")], messages: q }), "only the visitor's own words");
  assert.ok(!accepts({ messages: Array(13).fill(user("x")) }));
  assert.ok(!accepts({ messages: Array(9).fill(user("x".repeat(2500))) }), "too long without `earlier`");
  assert.ok(!accepts({ earlier: ["Why?"], messages: [] }), "no question");
});

test("the route hands the agent both parts", async () => {
  let body: Record<string, unknown> = {};
  process.env.AGENT_URL = "http://agent.invalid";
  const real = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return new Response("{}\n");
  };
  try {
    const sent = turnHistory(chat(14));
    const { earlier, messages } = chatRequest.parse(request(sent));
    await askAgent(new Request("http://localhost/api/chat"), "conversation", "visit", { earlier, messages });
    assert.deepEqual(body, { conversation_id: "conversation", session_id: "visit", ...sent });
    assert.equal((body.earlier as string[])[0], JD);
  } finally {
    globalThis.fetch = real;
  }
});
