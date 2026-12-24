import "server-only";
import { z } from "zod";
import { LIMITS } from "@/lib/chat-types";

// History is written by the browser, so nothing in it is trusted: every turn and the whole is capped (padded fake
// history used to be a way to make requests too big for the models).
const message = z
  .object({ role: z.enum(["user", "assistant"]), content: z.string().max(LIMITS.maxAnswerChars), starter: z.boolean().optional() })
  .refine((m) => m.role === "assistant" || m.content.length <= LIMITS.maxMessageChars, "message too long");
const totalChars = (list: { content: string }[]) => list.reduce((n, m) => n + m.content.length, 0);

export const chatRequest = z
  .object({
    sessionId: z.uuid().optional(),
    conversationId: z.uuid(),
    token: z.string().max(200).optional(), // issued with the conversation's first answer (lib/server/request.ts)
    page: z.string().max(200).default("/"),
    earlier: z.array(z.string().max(LIMITS.maxMessageChars)).max(LIMITS.maxEarlier).default([]), // an older tab sends none
    messages: z
      .array(message)
      .min(1)
      .max(LIMITS.maxHistory)
      .refine((m) => m.at(-1)?.role === "user" && m.at(-1)!.content.trim().length > 0, "last message must be from the user"),
  })
  .refine((r) => totalChars(r.messages) + r.earlier.join("").length <= LIMITS.maxHistoryChars, "history too long");

export const endRequest = z.object({
  sessionId: z.uuid().optional(),
  conversationId: z.uuid(),
  token: z.string().max(200).nullable(),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime(),
  reason: z.enum(["closed_chat", "left_site", "tab_hidden", "lead_submitted"]),
  page: z.string().max(200).default("/"),
  count: z.number().int().min(0).max(1000).optional(), // optional: a tab opened before this field existed doesn't send it
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(LIMITS.maxLoggedChars) }))
    .max(LIMITS.maxLoggedMessages)
    .refine((m) => totalChars(m) <= LIMITS.maxLoggedTotalChars, "transcript too long"),
});

export const leadRequest = endRequest.extend({
  lead: z.object({
    name: z.string().trim().min(1).max(80),
    email: z.email().max(120),
    company: z.string().trim().max(80).default(""),
    role: z.string().trim().max(80).default(""),
    phone: z.string().trim().max(30).regex(/^[+\d\s().-]*$/, "digits only").default(""),
    note: z.string().trim().max(600).default(""),
  }),
});

// "Book a call": the visitor's details and the slot. `chat` only when they booked from inside a conversation, so
// the event can carry a summary of it (signed like the lead form's).
export const bookRequest = z.object({
  start: z.iso.datetime(),
  name: z.string().trim().min(1).max(80),
  email: z.email().max(120),
  company: z.string().trim().max(80).default(""),
  topic: z.string().trim().min(3).max(600),
  page: z.string().max(200).default("/"),
  from: z.string().max(60).default(""),
  sessionId: z.uuid().optional(), // the visit, when they booked from the site's own buttons
  chat: z
    .object({
      sessionId: z.uuid().optional(),
      conversationId: z.uuid(),
      token: z.string().max(200).nullable(),
      messages: endRequest.shape.messages,
    })
    .optional(),
});

const short = (max: number) => z.string().trim().max(max).default("");

export const visitStart = z.object({ sessionId: z.uuid() });

// Both carry the visit's token from /api/visit/start (lib/server/request.ts visitToken).
export const visitRequest = z.object({
  sessionId: z.uuid(),
  token: z.string().max(100),
  startedAt: z.iso.datetime(),
  activeSeconds: z.number().int().min(0).max(86_400),
  pages: z.array(z.string().max(200).regex(/^\//)).max(60),
  actions: z.array(z.string().regex(/^[a-z_]{1,40}$/)).max(60),
  referrer: short(300),
  utm: short(200),
  screen: short(20),
  language: short(20),
  timezone: short(60),
});

export const liveRequest = z.object({
  sessionId: z.uuid(),
  token: z.string().max(100),
  page: z.string().max(200).regex(/^\//),
  first: z.boolean().optional(),
  referrer: short(300),
  utm: short(200),
});

export const json = (data: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });
