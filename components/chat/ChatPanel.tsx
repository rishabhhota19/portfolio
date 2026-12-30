"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { track } from "@/lib/analytics";
import { sessionId } from "@/lib/visit";
import site from "@/content/site.json";
import starters from "@/content/starters.json";
import {
  CHAT_TOKEN_HEADER,
  LIMITS,
  clip,
  newestWithin,
  turnHistory,
  type ChatMessage,
  type ChatRequest,
  type EndReason,
  type EndRequest,
  type Lead,
  type LeadRequest,
} from "@/lib/chat-types";
import { LazyPart } from "@/components/site/LazyPart";
import { agentCoversPage, useWideScreen } from "./agent-state";
import { AgentTabs } from "./AgentTabs";
import type { PendingQuestion } from "./ChatLauncher";
import { LeadForm } from "./LeadForm";
import { giveUpStep, keyboardOnScreen, marked, useKeyboardFit } from "./phone";
import dynamic from "next/dynamic";

// The booking card loads when Dumbledore (or the visitor) opens it, not with the chat.
const BookingCard = dynamic(() => import("@/components/booking/BookingCard").then((m) => m.BookingCard), { ssr: false });
import { Markdown } from "./Markdown";
import { StreamedGreeting } from "./StreamedGreeting";

type PageLink = { path: string; label: string };
// retry: the question a failed turn can send again (shown as "Try again" on the last message)
// thought: how long the first words of this answer took to arrive, in ms (shown as "Thought for 1.2 s")
type UiMessage = ChatMessage & { id: string; kind?: "starter" | "notice"; links?: PageLink[]; opened?: string; retry?: string; thought?: number };
type Status = "idle" | "waiting" | "streaming" | "offline";

// A command about where the visitor already is, with no page named (agent/pages.py MOVES).
type UiMove = "back" | "next" | "previous" | "top" | "bottom" | "down" | "up" | "written";

// "next" and "previous" walk the pages in the order the header shows them, from Home.
const PAGE_ORDER = site.sections.filter((s) => s.path === "/" || ("nav" in s && s.nav)).map((s) => s.path);

// What the agent streams (one JSON object per line) — see api/index.py.
type AgentEvent =
  | { type: "text" | "replace"; text: string }
  | { type: "navigate"; path: string; label: string; focus?: boolean }
  | { type: "ui"; move: UiMove }
  | { type: "links"; links: PageLink[]; auto?: boolean }
  | { type: "usage"; tokens: number }
  | { type: "book" }; // Dumbledore offers a time with Rishabh: the booking card opens under the answer

// Only this site's own pages: the agent can't send anyone elsewhere, and router.push never sees a javascript: URL.
const SITE_PATH = /^\/(?!\/)[a-z0-9\-/]*(#[a-z0-9\-]+)?$/i;

type Props = {
  open: boolean;
  onMinimize: () => void;
  /** The visitor ended the chat (the conversation is deleted), as opposed to putting it aside. */
  onEnd?: () => void;
  /** The pages behind this one, this one last, for "go back". The 3D page does its own going back. */
  trail?: RefObject<string[]>;
  pendingQuestion: PendingQuestion | null;
  onPendingHandled: () => void;
  /** Inside the 3D page (components/chat/EmbeddedAgent.tsx): the panel fills its frame, and instead of changing this
   * page it tells the page that hosts it where Dumbledore wants to go. */
  embedded?: boolean;
  /** The page the visitor is really on, when this chat is embedded in it (logged with each turn, never shown). */
  pagePath?: string;
};

/** What the embedded chat tells the page that hosts it (same origin only). */
export type EmbeddedChatMessage =
  | { source: "dumbledore"; type: "navigate"; path: string; focus?: boolean }
  | { source: "dumbledore"; type: "ui"; move: UiMove }
  | { source: "dumbledore"; type: "minimize" }
  | { source: "dumbledore"; type: "ready" };

export function tellHost(message: EmbeddedChatMessage) {
  if (window.parent !== window) window.parent.postMessage(message, window.location.origin);
}

const newId = () => crypto.randomUUID();

// The conversation's words live in React state only, never in localStorage. The agent's own memory of a chat holds
// which pages each turn read and showed, never the words (agent/memory.py), and goes when the chat ends. Closing the
// chat (×) or leaving the site wipes this; only a summary is logged via /api/chat/end.

/** Smooth scrolling, unless the visitor asked their system for less motion. */
const scrollBehavior = (): ScrollBehavior => (window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
export function ChatPanel({ open, onMinimize, onEnd, trail, pendingQuestion, onPendingHandled, embedded = false, pagePath }: Props) {
  const router = useRouter();
  const beside = useWideScreen() && !embedded; // a wide screen: the agent sits beside the site, not over it
  // Anywhere else (a phone, a tablet, the 3D page's window) height is what runs out, so only the question field and one
  // line about privacy stay put; who he is and the ready-made questions scroll away with the conversation.
  const tight = !beside;
  const currentPage = useCallback(() => pagePath ?? window.location.pathname, [pagePath]);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [status, setStatus] = useState<Status>("idle");
  const [input, setInput] = useState("");
  const [showLead, setShowLead] = useState(false);
  const [leadSent, setLeadSent] = useState(false);
  const [booking, setBooking] = useState<{ topic: string; chat: number } | null>(null); // the booking card is open in the chat (chat: which one)
  const [booked, setBooked] = useState(false);
  const bookedRef = useRef(false); // read by the stream handler, which outlives a render
  useEffect(() => {
    bookedRef.current = booked;
  }, [booked]);
  const [tokens, setTokens] = useState(0); // tokens this chat counted against the free limits (cached prompt tokens are free)
  const [announce, setAnnounce] = useState(""); // what a screen reader hears: each finished answer once, not every streamed line
  const [chatRun, setChatRun] = useState(0); // counts chats in this tab, so each new one streams the greeting again
  const [greeted, setGreeted] = useState(false);
  const [ending, setEnding] = useState(false); // End chat was tapped once, on a touch screen: it asks before it deletes
  const [cut, setCut] = useState(false); // the last paste was longer than one message may be, and was cut to fit

  const conversation = useRef<{ id: string; startedAt: string } | null>(null);
  const token = useRef<string | null>(null);
  const chatNo = useRef(0); // goes up at End chat: a reply that was still on its way then belongs to the old chat, not the new
  const logged = useRef({ count: 0, ended: false }); // how much of this chat the server has, and whether as its end
  const messagesRef = useRef<UiMessage[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const talkRef = useRef<HTMLDivElement>(null); // what scrolls inside it
  const formRef = useRef<HTMLDivElement>(null); // "Share your details" or the booking card, when open
  const toForm = useRef(false); // the visitor just opened a form: that is what they want to see, not the last answer
  const pinned = useRef(true); // the reader is following the conversation: new lines come into view
  const lastTop = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const restTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // When the element that had keyboard focus goes away (a quick answer, "Try again", a form that closes), focus moves to
  // the question field, the next thing to use, instead of falling to the top of the page. Where that would pop a
  // keyboard up over the conversation it moves to the chat itself, and the visitor taps the field when they want it.
  const focusChat = useCallback(() => (keyboardOnScreen() ? sheetRef.current?.focus({ preventScroll: true }) : inputRef.current?.focus()), []);
  const focusComposer = useCallback(() => requestAnimationFrame(focusChat), [focusChat]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // A conversation starts with its first message, not when the panel opens.
  const currentConversation = () => {
    conversation.current ??= { id: newId(), startedAt: new Date().toISOString() };
    return conversation.current;
  };

  const transcript = (list: UiMessage[]): ChatMessage[] =>
    list
      .filter((m) => m.kind !== "notice" && m.content.trim())
      .map(({ role, content, kind }) => ({
        role,
        content: clip(content, role === "user" ? LIMITS.maxMessageChars : LIMITS.maxAnswerChars),
        ...(kind === "starter" ? { starter: true } : {}),
      }));

  const endPayload = useCallback((reason: EndReason): EndRequest => {
    const convo = currentConversation();
    return {
      sessionId: sessionId(),
      conversationId: convo.id,
      token: token.current,
      startedAt: convo.startedAt,
      endedAt: new Date().toISOString(),
      reason,
      page: currentPage(),
      count: transcript(messagesRef.current).length,
      messages: newestWithin(
        transcript(messagesRef.current)
          .slice(-LIMITS.maxLoggedMessages)
          .map((m) => ({ ...m, content: clip(m.content, LIMITS.maxLoggedChars) })),
        LIMITS.maxLoggedTotalChars,
      ),
    };
  }, [currentPage]);

  // Sends the transcript for summarising. keepalive lets it finish while the page unloads. A tab switch is only a
  // pause: the real end of the same transcript still goes out after it (closing a tab fires both, the pause first),
  // or the chat would keep its pause note and never get a summary.
  const logEnd = useCallback(
    (reason: EndReason) => {
      const count = transcript(messagesRef.current).length;
      const pause = reason === "tab_hidden";
      const last = logged.current;
      if (count === 0 || (count === last.count && (pause || last.ended))) return;
      logged.current = { count, ended: !pause };
      try {
        fetch("/api/chat/end", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(endPayload(reason)),
          keepalive: true,
        }).catch(() => {});
      } catch {}
    },
    [endPayload],
  );

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") logEnd("tab_hidden");
    };
    const onPageHide = () => logEnd("left_site");
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [logEnd]);

  // Follows the conversation down as it grows, but never past the start of the last turn: an answer taller than the
  // window is read from its first line, so once the question is at the top the view stays there. It only ever moves
  // down, and only for a reader who hasn't scrolled back up to reread.
  const follow = useCallback(() => {
    const list = scrollRef.current;
    if (!list || !pinned.current) return;
    const start = (toForm.current && formRef.current) || [...list.querySelectorAll("[data-turn]")].pop();
    if (!start) return; // only the greeting so far: it is read from the top
    const from = start.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - 12;
    const top = Math.min(from, list.scrollHeight - list.clientHeight);
    if (top > list.scrollTop + 1) list.scrollTo({ top, behavior: scrollBehavior() });
  }, []);
  useEffect(follow, [messages, showLead, booking, follow]);
  // The rest of what changes the room or the length: a form that loads its open times, a keyboard, a turned phone.
  useEffect(() => {
    const sizes = new ResizeObserver(follow);
    for (const el of [scrollRef.current, talkRef.current]) if (el) sizes.observe(el);
    return () => sizes.disconnect();
  }, [follow]);
  const onListScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) pinned.current = true;
    else if (el.scrollTop < lastTop.current - 2) pinned.current = false;
    lastTop.current = el.scrollTop;
  };

  useEffect(() => {
    if (open) focusChat();
  }, [open, focusChat]);

  // On a phone or tablet the chat covers the whole screen, so it is modal there: the site behind it is inert (no Tab,
  // no screen reader) until the visitor goes back to it. Beside the site on a wide screen, both stay in use.
  const modal = open && !beside && !embedded;
  useKeyboardFit(sheetRef, modal);
  useEffect(() => {
    const shell = document.querySelector<HTMLElement>(".site-shell");
    if (!modal || !shell) return;
    shell.inert = true;
    return () => {
      shell.inert = false;
    };
  }, [modal]);

  const append = (m: Omit<UiMessage, "id">) => {
    const msg = { ...m, id: newId() };
    setMessages((prev) => [...prev, msg]);
    return msg.id;
  };

  const updateMessage = (id: string, patch: Partial<UiMessage>) =>
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m)));

  // A 503 (budget spent, agent restarting, every model paused) rests the chat for a moment, not until End chat:
  // the input comes back on its own, and the failed turn offers "Try again" meanwhile.
  const rest = (seconds: number) => {
    if (restTimer.current) clearTimeout(restTimer.current);
    setStatus("offline");
    restTimer.current = setTimeout(() => {
      restTimer.current = null;
      setStatus("idle");
    }, seconds * 1000);
  };
  const wake = () => {
    if (restTimer.current) clearTimeout(restTimer.current);
    restTimer.current = null;
  };
  useEffect(() => wake, []);

  // Dumbledore taking the visitor somewhere. The chat lives in the layout, so it survives the navigation.
  // Embedded in the 3D page, the page that hosts the chat does the travelling (it warps to the matching chamber).
  const goTo = useCallback(
    (path: string, source: "agent" | "button", focus = true) => {
      if (!SITE_PATH.test(path)) return;
      track("agent_navigate", { path, source }); // our own page path, never visitor text
      if (embedded) return tellHost({ source: "dumbledore", type: "navigate", path, focus });
      if (path !== window.location.pathname + window.location.hash) {
        // Covering the page, the chat has a step of its own in the tab's history (phone.ts): the new page takes it.
        if (agentCoversPage()) {
          giveUpStep();
          router.replace(path);
        } else router.push(path);
      }
      // Phones and tablets show the chat full-screen: step aside so the visitor sees the page they asked for.
      if (focus && agentCoversPage()) onMinimize();
    },
    [router, onMinimize, embedded],
  );

  // Dumbledore doing what was asked where the visitor already is. Embedded, the 3D page does it, in chambers.
  const moveUi = useCallback(
    (what: UiMove) => {
      track("agent_move", { what });
      if (embedded) return tellHost({ source: "dumbledore", type: "ui", move: what });
      if (what === "written") return goTo("/", "agent");
      if (what === "next" || what === "previous") {
        const at = PAGE_ORDER.indexOf(`/${window.location.pathname.split("/")[1] ?? ""}`);
        const step = what === "next" ? 1 : -1;
        return goTo(PAGE_ORDER[(at + step + PAGE_ORDER.length) % PAGE_ORDER.length], "agent");
      }
      if (what === "back") {
        const steps = marked() ? 2 : 1; // past the chat's own step, if it still has one
        // "Go back" must never send them off the site. Newer browsers say how far back this site goes; for the rest
        // there is the trail.
        const depth = (window as { navigation?: { currentEntry?: { index: number } | null } }).navigation?.currentEntry?.index;
        if (depth === undefined ? (trail?.current.length ?? 0) < 2 : depth < steps) return goTo("/", "agent");
        giveUpStep();
        window.history.go(-steps);
      } else {
        giveUpStep(); // or closing the chat would put the page back where it was
        const page = window.innerHeight * 0.8;
        const top = what === "top" ? 0 : what === "bottom" ? document.documentElement.scrollHeight : window.scrollY + (what === "down" ? page : -page);
        window.scrollTo({ top, behavior: scrollBehavior() });
      }
      if (agentCoversPage()) onMinimize(); // the chat covers a phone: step aside
    },
    [embedded, goTo, onMinimize, trail],
  );

  const ask = useCallback(
    // retryOf: a failed reply's id — the same question goes again and that reply is reused, so nothing shows twice.
    async (raw: string, retryOf?: string) => {
      const text = clip(raw.trim(), LIMITS.maxMessageChars);
      if (!text || status === "waiting" || status === "streaming") return;

      const userCount = messagesRef.current.filter((m) => m.role === "user").length;
      if (!retryOf && userCount >= LIMITS.maxSessionMessages) {
        const limit = "That's the limit for one chat. Leave your details and Mr. Hota will pick it up from here.";
        append({ role: "assistant", kind: "notice", content: limit });
        setAnnounce(limit);
        toForm.current = false;
        setShowLead(true);
        return;
      }

      // On a retry the conversation is cut at the failed reply: the question before it goes again, and neither that
      // reply (a broken-off answer would make the history end on the assistant) nor anything after it is sent.
      const failedAt = retryOf ? messagesRef.current.findIndex((m) => m.id === retryOf) : -1;
      if (retryOf && failedAt < 0) return; // that reply is gone (the chat was cleared): nothing left to retry
      const asked = retryOf
        ? transcript(messagesRef.current.slice(0, failedAt))
        : [...transcript(messagesRef.current), { role: "user" as const, content: text }];
      let questionId: string | undefined;
      if (retryOf) {
        track("chat_retry");
        updateMessage(retryOf, { kind: undefined, content: "", retry: undefined, thought: undefined, opened: undefined, links: undefined });
      } else {
        questionId = append({ role: "user", content: text });
        track("chat_question", { page: currentPage() }); // never the question text
      }
      pinned.current = true; // a new question brings the end of the conversation back into view
      toForm.current = false;
      setEnding(false);
      if (keyboardOnScreen()) focusChat(); // the keyboard goes down: the answer gets the whole screen
      setInput("");
      setCut(false);
      wake(); // a retry while resting: this answer decides the status now
      setStatus("waiting");
      const replyId = retryOf ?? append({ role: "assistant", content: "" });

      const controller = new AbortController();
      abortRef.current = controller;
      let full = ""; // the answer so far: a connection that drops part-way keeps it
      const askedAt = performance.now();
      let thought: number | undefined; // how long the first words took, once they arrive
      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          // The token from this conversation's first answer: with it the server counts this as the same chat.
          body: JSON.stringify({
            sessionId: sessionId(),
            conversationId: currentConversation().id,
            token: token.current ?? undefined,
            ...turnHistory(asked),
            page: currentPage(),
          } satisfies ChatRequest),
          signal: controller.signal,
        });
        const issued = res.headers.get(CHAT_TOKEN_HEADER);
        if (issued) token.current = issued;

        if (!res.ok || !res.body) {
          const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string; retryAfter?: number };
          const message = data.message ?? `Something went wrong. Try again in a moment, or email ${site.email}.`;
          if (data.error === "offline") {
            // Resting: the turn stays, with "Try again", and the input comes back on its own.
            track("chat_paused");
            rest(Math.min(Math.max(Number(data.retryAfter) || 30, 10), 600)); // the route says how long; 30 s otherwise
            updateMessage(replyId, { kind: "notice", content: message, retry: text });
          } else if (retryOf) {
            setStatus("idle");
            updateMessage(replyId, { kind: "notice", content: message, retry: text });
          } else {
            // Turned away before it was asked (too fast, the bot check, a limit): the question goes back into the field,
            // so a long pasted job description is never lost, and only the reason stays in the conversation.
            setStatus("idle");
            setMessages((prev) => prev.filter((m) => m.id !== questionId).map((m) => (m.id === replyId ? { ...m, kind: "notice", content: message } : m)));
            setInput((now) => now || text);
            focusComposer();
          }
          if (data.error === "chat_limit") setShowLead(true); // this chat is done: the way to reach him opens
          setAnnounce(message);
          return;
        }

        setStatus("streaming");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let pending = ""; // a line that hasn't fully arrived yet
        let navigated = false; // this turn already took the visitor somewhere
        let openedPath = ""; // the page it opened: named again after a "replace", it gets its note back and moves nobody
        let finished = false; // every finished turn ends with a "usage" line (api/index.py); a turn without one broke off
        let replaced = false; // the last text came whole from the server ("replace"), not streamed
        const handle = (line: string) => {
          if (!line.trim()) return;
          let event: AgentEvent;
          try {
            event = JSON.parse(line);
          } catch {
            return;
          }
          if (thought === undefined && (event.type === "text" || event.type === "replace")) thought = performance.now() - askedAt;
          if (event.type === "text") {
            full += event.text;
            replaced = false;
          } else if (event.type === "replace") {
            // The server swapped what was shown (a check rewrote it, or the model broke off): the page note and the
            // links belonged to the old words, so they go, and the pages of the new answer (sent next) count afresh.
            full = event.text;
            replaced = true;
            navigated = false;
            updateMessage(replyId, { opened: undefined, links: undefined });
          } else if (event.type === "links") {
            // The pages the answer was about arrive after the answer. Dumbledore goes to the first one by itself, no
            // button to click (unless this turn navigated already); the others stay as "take me there" buttons.
            const [first, ...rest] = event.links.filter((l) => SITE_PATH.test(l.path));
            if (first && !navigated && event.auto !== false) {
              navigated = true;
              updateMessage(replyId, { opened: first.label, links: rest });
              if (first.path !== openedPath) goTo(first.path, "agent", false); // the answer stays in view; on a phone the visitor steps out to the page
              openedPath = first.path;
            } else updateMessage(replyId, { links: [first, ...rest].filter(Boolean) });
          } else if (event.type === "usage") {
            finished = true;
            setTokens((t) => t + (Number(event.tokens) || 0));
          } else if (event.type === "book") {
            // The question that led here is what they want to talk about; they can change it in the card.
            if (!bookedRef.current) setBooking({ topic: text.length > 12 ? text.slice(0, 600) : "", chat: chatNo.current });
          } else if (event.type === "ui") {
            navigated = true;
            moveUi(event.move);
          } else if (event.type === "navigate" && SITE_PATH.test(event.path)) {
            navigated = true;
            updateMessage(replyId, { opened: event.label });
            if (event.path !== openedPath) goTo(event.path, "agent", event.focus);
            openedPath = event.path;
          }
          updateMessage(replyId, { content: full, thought });
        };
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
          pending = lines.pop() ?? "";
          lines.forEach(handle);
        }
        handle(pending);
        if (!finished) {
          // Broke off: keep what arrived, say so (unless the server already did, in its own words), offer Try again.
          const content = !full.trim() ? "The answer broke off before it began." : replaced ? full : `${full}\n\n_The answer broke off before the end._`;
          updateMessage(replyId, { content, retry: text });
          setAnnounce("The answer broke off. You can try again.");
        } else {
          if (!full.trim()) updateMessage(replyId, { content: "I couldn't come up with an answer for that — try rephrasing?" });
          setAnnounce(full.replace(/[*_`]|\[([^\]]+)\]\([^)]*\)/g, "$1").trim() || "No answer came back; try rephrasing."); // plain words, no markdown
        }
        setStatus("idle");
      } catch (err) {
        if ((err as Error).name === "AbortError") {
          // Stopped by the visitor (Stop, or End chat, which clears the conversation anyway).
          updateMessage(replyId, full.trim() ? { content: `${full}\n\n_Stopped._` } : { kind: "notice", content: "Stopped.", retry: text });
          setAnnounce("Stopped.");
        } else {
          // Keep what arrived: a dropped connection shouldn't take the half answer with it.
          const content = full.trim() ? `${full}\n\n_The connection dropped before the end — try again?_` : "Connection hiccup. Please try again.";
          updateMessage(replyId, { content, retry: text });
          setAnnounce("The connection dropped. You can try again.");
        }
        setStatus("idle");
      } finally {
        abortRef.current = null;
      }
    },
    [status, goTo, moveUi, currentPage, focusChat, focusComposer],
  );

  const stop = () => abortRef.current?.abort();
  const busy = status === "waiting" || status === "streaming";

  // Questions from "Ask the agent" buttons elsewhere on the site. The id guard makes this
  // run once per click even when the effect re-runs (React dev double-invokes effects). One pressed while an answer is
  // still coming waits for it: ask() turns questions away then, and it would be lost.
  const handledQuestion = useRef<number | null>(null);
  useEffect(() => {
    if (pendingQuestion && open && !busy && handledQuestion.current !== pendingQuestion.id) {
      handledQuestion.current = pendingQuestion.id;
      ask(pendingQuestion.text);
      onPendingHandled();
    }
  }, [pendingQuestion, open, busy, ask, onPendingHandled]);

  // A ready-made question answers at once and, like a typed one, takes the visitor to the page that proves it.
  const pickStarter = (q: string, a: string, show?: PageLink) => {
    track("chat_quick_answer", { question: q }); // our own canned question, not visitor text
    pinned.current = true;
    toForm.current = false;
    append({ role: "user", content: q, kind: "starter" });
    append({ role: "assistant", content: a, kind: "starter", ...(show ? { opened: show.label } : {}) });
    setAnnounce(a.replace(/[*_`]|\[([^\]]+)\]\([^)]*\)/g, "$1")); // read out like a typed answer
    focusComposer(); // the quick-answer buttons are gone now
    if (show) goTo(show.path, "agent", false); // the answer stays in view; the page moves beside or behind it
  };

  const endChat = () => {
    track("chat_ended", { messages: messagesRef.current.length });
    chatNo.current += 1;
    abortRef.current?.abort();
    wake();
    logEnd("closed_chat");
    setMessages([]);
    setChatRun((n) => n + 1); // a new chat greets the visitor again
    setGreeted(false);
    setStatus("idle");
    setShowLead(false);
    setLeadSent(false);
    setBooking(null);
    setBooked(false);
    setInput("");
    setTokens(0);
    token.current = null;
    logged.current = { count: 0, ended: false };
    conversation.current = null;
    setEnding(false);
    pinned.current = true;
    toForm.current = false;
    onEnd?.();
    onMinimize();
  };
  // Ending deletes the conversation, and on a touch screen the button sits a thumb's width from the tabs.
  const onEndPressed = () => (messages.length && keyboardOnScreen() ? setEnding(true) : endChat());
  const endConfirm = (
    <span role="group" aria-label="End the chat?" className="flex shrink-0 items-center gap-1 text-sm">
      <button
        type="button"
        autoFocus
        onClick={() => {
          setEnding(false);
          focusComposer();
        }}
        className="min-h-11 rounded-full px-3 text-muted transition-colors duration-300 hover:text-ink"
      >
        Keep
      </button>
      <button type="button" onClick={endChat} className="min-h-11 rounded-full border border-accent px-3.5 text-accent transition-colors duration-300 hover:bg-accent hover:text-accent-ink">
        Delete chat
      </button>
    </span>
  );

  const submitLead = async (lead: Lead) => {
    const body: LeadRequest = { ...endPayload("lead_submitted"), lead };
    const chat = chatNo.current;
    try {
      const res = await fetch("/api/lead", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const said = (await res.json().catch(() => null)) as { message?: string } | null;
        return said?.message ?? `Couldn't send that — please email ${site.email} directly.`;
      }
      track("lead_submitted");
      if (chat !== chatNo.current) return null; // sent, but that chat was ended meanwhile: the new one starts clean
      // The server has this much of the chat, but the chat goes on: its real end is still sent (it writes nothing
      // new for the same transcript, and tells the agent to forget the conversation).
      logged.current = { count: transcript(messagesRef.current).length, ended: false };
      setLeadSent(true);
      setShowLead(false);
      const thanks = `Thanks, ${lead.name.split(" ")[0] || "there"} — Mr. Hota has your details and will reach out at ${lead.email}.`;
      append({ role: "assistant", kind: "notice", content: thanks });
      setAnnounce(thanks);
      focusComposer();
      return null;
    } catch {
      return `Couldn't send that — please email ${site.email} directly.`;
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    ask(input);
  };

  const showStarters = greeted && (messages.length === 0 || status === "offline"); // they follow the greeting
  // Before the first question, beside the site: the greeting and the question field sit in the middle of the sheet,
  // and the field goes to the bottom once the conversation starts. Same elements either way, only placed differently.
  const centred = beside && messages.length === 0 && !showLead && !booking;
  // The two ways to reach Mr. Hota sit with the ready-made questions until the conversation starts, then above the
  // question field. In a tight window an open form takes their place.
  const reachBelow = tight ? messages.length > 0 && !showLead && !booking : !centred;

  const bookingChat = () => {
    const end = endPayload("lead_submitted");
    return { sessionId: end.sessionId, conversationId: end.conversationId, token: end.token, messages: end.messages };
  };
  const onBooked = (when: string, name: string, chat: number) => {
    if (chat !== chatNo.current) return; // booked, but the chat it was asked in was ended meanwhile
    setBooked(true);
    setBooking(null);
    logged.current = { count: transcript(messagesRef.current).length, ended: false };
    const sent = `Sent, ${name.split(" ")[0] || "there"}: ${when} is held for you. Once Mr. Hota approves, the Google Meet invite lands in your inbox.`;
    append({ role: "assistant", kind: "notice", content: sent });
    setAnnounce(sent);
    focusComposer();
  };
  const showForm = () => {
    toForm.current = true;
    pinned.current = true;
  };
  const bookButton =
    !booked && !booking ? (
      <button
        type="button"
        onClick={() => {
          setShowLead(false);
          showForm();
          setBooking({ topic: "", chat: chatNo.current });
        }}
        className="rounded-full border border-accent/50 px-3.5 py-2 text-left text-[0.82rem] text-accent transition-colors duration-300 hover:bg-accent hover:text-accent-ink pointer-coarse:min-h-11"
      >
        Book a call
      </button>
    ) : null;
  const leadButton =
    !leadSent && !showLead ? (
      <button
        type="button"
        onClick={() => {
          showForm();
          setShowLead(true);
        }}
        className="rounded-full border border-rule px-3.5 py-2 text-left text-[0.82rem] text-muted transition-colors duration-300 hover:border-accent hover:text-accent pointer-coarse:min-h-11"
      >
        ✉ Share your details
      </button>
    ) : null;
  const seconds = (ms: number) => `${ms < 9950 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)} s`;

  const identity = (
    <>
      <span className="grid size-11 shrink-0 place-items-center rounded-full border border-accent/60 font-serif text-xl italic text-accent" aria-hidden>
        D
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium leading-tight">
          Dumbledore <span className="font-normal text-muted">· AI concierge</span>
        </p>
        <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
          <span
            className={`inline-block size-1.5 shrink-0 rounded-full ${status === "offline" ? "bg-muted" : "bg-accent pulse-dot"}`}
            aria-hidden
          />
          {status === "offline" ? (
            "Resting a moment · quick answers below"
          ) : (
            <span>
              Answers from his real work
              {embedded ? null : " · takes you to any page" /* no room beside the two buttons of the 3D page's window */}
            </span>
          )}
        </p>
      </div>
    </>
  );
  // Ready-made questions: with the conversation in a tight window; beside the site, under the question field while the
  // sheet is centred and above it otherwise.
  const quickAnswers = showStarters ? (
    <div className={`mx-auto flex w-full max-w-2xl flex-wrap gap-2 ${tight ? "" : centred ? "order-1 px-5 pt-4" : "px-5 pb-1"}`}>
      {starters.map((s) => (
        <button
          key={s.q}
          type="button"
          onClick={() => pickStarter(s.q, s.a, "show" in s ? s.show : undefined)}
          className="rounded-full border border-rule px-3.5 py-2 text-left text-[0.82rem] text-muted transition-colors duration-300 hover:border-accent hover:text-accent pointer-coarse:min-h-11"
        >
          {s.q}
        </button>
      ))}
      {reachBelow ? null : bookButton}
      {reachBelow ? null : leadButton}
    </div>
  ) : null;
  const quota =
    tokens > 0 ? (
      <span
        className={tight ? "block pt-1 text-xs text-muted" : "label ml-auto !text-[0.62rem]"}
        title="Tokens this chat counted against the AI models' free limits. Prompt tokens a model served from its cache are free and not included."
      >
        This chat · {tokens.toLocaleString("en-IN")} tokens of free quota
      </span>
    ) : null;

  return (
    <section
      ref={sheetRef}
      tabIndex={-1}
      role="dialog"
      aria-label="Chat with Dumbledore, Mr. Hota's AI concierge"
      aria-modal={modal}
      hidden={!open}
      onKeyDown={(e) => {
        if (e.key === "Escape") onMinimize();
      }}
      className={
        embedded
          ? "chat-sheet fixed inset-0 z-50 flex flex-col bg-paper outline-none" // the host page draws the frame
          : // Phones and tablets: the whole screen, with Agent · Site tabs. Wide screens: a sheet over the left 40%,
            // the site beside it (app/globals.css moves it), with one tight corner where the two meet.
            "agent-sheet chat-sheet fixed inset-0 z-50 flex flex-col bg-paper outline-none vp-lg:inset-auto vp-lg:bottom-3 vp-lg:left-3 vp-lg:top-3 vp-lg:w-[calc(40vw-1.5rem)] vp-lg:overflow-hidden vp-lg:rounded-[2rem] vp-lg:rounded-tr-[0.6rem] vp-lg:border vp-lg:border-accent/30 vp-lg:bg-surface/70 vp-lg:shadow-[var(--lift)]"
      }
    >
      {!embedded ? (
        <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-2 vp-lg:hidden">
          <AgentTabs
            view="agent"
            onPick={(view) => {
              setEnding(false);
              if (view === "site") onMinimize();
            }}
          />
          {ending ? (
            endConfirm
          ) : (
            <button type="button" onClick={onEndPressed} className="rounded-full px-3 py-2 text-sm text-muted transition-colors duration-300 hover:text-accent pointer-coarse:min-h-11" aria-label="End chat and delete this conversation">
              End chat
            </button>
          )}
        </div>
      ) : null}

      {/* Header. Beside the site and in the 3D page's window it carries two round buttons; on a phone the tabs row above
          does both jobs, and who he is opens the conversation instead. */}
      {beside || embedded ? (
        <header className={`flex items-center pt-4 vp-lg:pt-5 ${embedded ? "gap-2.5 px-4 pb-2" : "gap-3 px-5 pb-3"}`}>
          {identity}
          {ending ? (
            endConfirm
          ) : (
            <div className="flex">
              <button type="button" onClick={onMinimize} className="grid size-9 place-items-center rounded-full text-muted transition-colors duration-300 hover:bg-surface hover:text-ink pointer-coarse:size-11" aria-label="Minimize chat (keeps this conversation)" title="Put the agent away — keeps the chat while you browse">
                —
              </button>
              <button type="button" onClick={onEndPressed} className="grid size-9 place-items-center rounded-full text-muted transition-colors duration-300 hover:bg-surface hover:text-accent pointer-coarse:size-11" aria-label="End chat and delete this conversation" title="End chat — deletes this conversation">
                ✕
              </button>
            </div>
          )}
        </header>
      ) : null}

      {/* Messages. One hidden status line announces each finished answer; a live region on the list would re-read
          every streamed line. */}
      <p className="sr-only" role="status" aria-live="polite">
        {announce}
      </p>
      <div className="flex min-h-0 flex-1 flex-col">
        {centred ? <div className="flex-1" aria-hidden /> : null}
        <div
          ref={scrollRef}
          onScroll={onListScroll}
          className={`overflow-y-auto overscroll-contain px-5 py-4 [scrollbar-color:var(--rule)_transparent] [scrollbar-width:thin] ${centred ? "flex-none" : "flex-1"} ${tight ? "pointer-coarse:pt-2" : ""}`}
        >
          <div ref={talkRef} className="mx-auto w-full max-w-2xl space-y-4">
            {beside || embedded ? null : <div className="flex items-center gap-3">{identity}</div>}
            {/* Dumbledore speaks without a bubble; only the visitor's words sit in a shape. */}
            <div className={`font-serif leading-snug ${centred ? "text-[1.55rem]" : "max-w-[94%] text-[1.2rem]"}`}>
              <StreamedGreeting key={chatRun} active={open} onDone={() => setGreeted(true)} />
            </div>
            {tight && messages.length === 0 ? quickAnswers : null}

            {messages.map((m) =>
              m.role === "user" ? (
                <div key={m.id} data-turn className="ml-auto w-fit max-w-[85%] rounded-[1.4rem] rounded-br-md border border-accent/30 bg-accent/10 px-4 py-2.5 text-[0.95rem] leading-relaxed">
                  {m.content}
                </div>
              ) : (
                <div
                  key={m.id}
                  data-turn={m.kind === "notice" ? "" : undefined}
                  className={`max-w-[94%] text-[0.95rem] leading-relaxed [overflow-wrap:anywhere] ${
                    m.kind === "notice" ? "rounded-2xl border border-dashed border-rule px-4 py-3 text-muted" : "px-0.5"
                  }`}
                >
                  {m.content ? (
                    <>
                      {m.thought !== undefined && m.kind !== "notice" ? <p className="mb-1.5 text-xs text-muted">Thought for {seconds(m.thought)}</p> : null}
                      <Markdown text={m.content} onPage={tight ? (href) => goTo(href, "button") : undefined} />
                    </>
                  ) : (
                    <span className="thinking text-sm">Thinking…</span>
                  )}
                  {m.opened ? (
                    // The chat covers the page it just moved on a phone or tablet, so one tap shows it. (Embedded, this
                    // frame is always narrow: it's the 3D page's width that says whether it's a phone.)
                    (embedded ? window.parent.innerWidth < 640 : !beside) ? (
                      // Here the chat covers the site, so the page it just opened is out of sight: say so plainly.
                      <button
                        type="button"
                        onClick={onMinimize}
                        className="mt-3 inline-flex items-center gap-2 rounded-full bg-accent px-4 py-2 text-left text-sm font-medium text-accent-ink shadow-[0_8px_24px_-12px_var(--accent)] pointer-coarse:min-h-11 pointer-coarse:shadow-none"
                      >
                        View {m.opened} →
                      </button>
                    ) : (
                      <p className="label mt-1 !text-[0.62rem]">↗ Opened {m.opened}</p>
                    )
                  ) : null}
                  {m.retry && m.id === messages[messages.length - 1]?.id ? (
                    <button
                      type="button"
                      onClick={() => {
                        ask(m.retry ?? "", m.id);
                        focusComposer(); // this button goes while the answer is on its way
                      }}
                      disabled={busy}
                      className="mt-2 rounded-full border border-accent/50 px-3 py-1.5 text-xs text-accent transition-colors duration-300 hover:bg-accent hover:text-accent-ink disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:px-4"
                    >
                      Try again
                    </button>
                  ) : null}
                  {m.links?.length ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {m.links.map((l) => (
                        <button
                          key={l.path}
                          type="button"
                          onClick={() => goTo(l.path, "button")}
                          title={l.label}
                          className="max-w-full truncate rounded-full border border-accent/50 px-3 py-1.5 text-left text-xs text-accent transition-colors duration-300 hover:bg-accent hover:text-accent-ink pointer-coarse:min-h-11 pointer-coarse:px-4"
                        >
                          Take me to {l.label} →
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ),
            )}

            {tight && messages.length > 0 ? quickAnswers : null}
            {tight && !busy ? quota : null}

            {showLead || booking ? (
              <div ref={formRef} className="space-y-4">
                {showLead ? (
                  <LeadForm
                    onSubmit={submitLead}
                    onCancel={() => {
                      setShowLead(false);
                      focusComposer();
                    }}
                  />
                ) : null}
                {booking ? (
                  <LazyPart what="The booking form">
                    <BookingCard
                      page={currentPage}
                      compact
                      focusOnOpen
                      from="chat"
                      topic={booking.topic}
                      chat={bookingChat}
                      onBooked={(when, name) => onBooked(when, name, booking.chat)}
                      onCancel={() => {
                        setBooking(null);
                        focusComposer();
                      }}
                    />
                  </LazyPart>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        {tight ? null : quickAnswers}

        {/* Composer */}
        <div className={`mx-auto w-full max-w-2xl pt-2 ${tight ? "px-3 short:pb-2" : "px-4"}`}>
          <div className="mb-2 flex items-center justify-between gap-2 empty:hidden short:hidden">
            {reachBelow && (bookButton || leadButton) ? (
              <span className="flex flex-wrap gap-2">
                {bookButton}
                {leadButton}
              </span>
            ) : null}
            {tight ? null : quota}
          </div>
          {/* One pill: the words and the send button share it. */}
          <form
            onSubmit={onSubmit}
            className="flex items-end gap-2 rounded-[1.7rem] border border-rule bg-surface py-1.5 pl-5 pr-1.5 transition-colors duration-300 focus-within:border-accent/70"
          >
            <label htmlFor="agent-input" className="sr-only">
              Ask Dumbledore about Mr. Hota
            </label>
            <textarea
              id="agent-input"
              ref={inputRef}
              value={input}
              onChange={(e) => {
                setCut(e.target.value.length > LIMITS.maxMessageChars); // a paste longer than a message may be
                setInput(clip(e.target.value, LIMITS.maxMessageChars));
              }}
              onKeyDown={(e) => {
                // Not the Enter that accepts a word in an input method (Hindi, Japanese, Chinese…): it isn't "send".
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  ask(input);
                }
              }}
              rows={1}
              enterKeyHint="send"
              placeholder={status === "offline" ? "Dumbledore is resting a moment — try again shortly" : tight ? "Ask about his work" : "Ask about his work, or “take me to…”"}
              disabled={status === "offline"}
              className="max-h-32 min-h-[2.6rem] flex-1 resize-none bg-transparent py-2.5 text-[0.95rem] pointer-coarse:min-h-11 pointer-coarse:text-base outline-none focus-visible:outline-none placeholder:text-muted placeholder-shown:overflow-hidden placeholder-shown:text-ellipsis placeholder-shown:whitespace-nowrap disabled:opacity-60"
            />
            {/* While an answer is coming, the same button stops it. */}
            {busy ? (
              <button
                type="button"
                onClick={stop}
                aria-label="Stop the answer"
                title="Stop"
                className="grid size-[2.6rem] pointer-coarse:size-11 shrink-0 place-items-center rounded-full bg-accent text-accent-ink transition-opacity duration-300"
              >
                <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden fill="currentColor">
                  <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" />
                </svg>
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim() || status === "offline"}
                aria-label="Send"
                className="grid size-[2.6rem] pointer-coarse:size-11 shrink-0 place-items-center rounded-full bg-accent text-accent-ink transition-opacity duration-300 disabled:bg-rule disabled:text-muted"
              >
                <svg viewBox="0 0 16 16" className="size-4" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
                </svg>
              </button>
            )}
          </form>
          {/* Shown only near the limit: a long paste (a job description) must never be cut without a word. The notice
              sits in a region that is always there, so a screen reader announces it when it appears; the running count
              is for the eye only, or it would be read out on every keystroke. */}
          <p className={`label text-right !text-[0.62rem] ${cut || input.length >= LIMITS.maxMessageChars * 0.8 ? "mt-2" : "sr-only"}`}>
            <span aria-live="polite">{cut ? "Cut to fit: check the must-haves are still there · " : ""}</span>
            {input.length >= LIMITS.maxMessageChars * 0.8 ? (
              <span aria-hidden>
                {input.length.toLocaleString("en-IN")} / {LIMITS.maxMessageChars.toLocaleString("en-IN")}
              </span>
            ) : null}
          </p>
        </div>
        {centred ? <div className="order-2 flex-1" aria-hidden /> : null}
        {/* What happens to the visitor's words: said in full beside the site, in one line where the window is tight (the
            privacy page has the whole of it), and always before the first question is sent. */}
        <p className={`order-3 mx-auto w-full max-w-2xl leading-snug text-muted short:hidden ${tight ? "px-4 pb-2.5 pt-2 text-center text-xs" : "px-6 pb-4 pt-2.5 text-[0.7rem]"}`}>
          {tight
            ? "Messages go to AI models; a short summary is kept."
            : "Your messages go to the AI models that answer them. Dumbledore remembers which pages he used, never your words, and forgets the chat when you end it; a short summary is kept so Mr. Hota can follow up."}{" "}
          <button type="button" onClick={() => goTo("/privacy", "button")} className="underline underline-offset-2 hover:text-accent pointer-coarse:-mx-3 pointer-coarse:-my-3.5 pointer-coarse:px-3 pointer-coarse:py-3.5">
            Privacy
          </button>
        </p>
      </div>
    </section>
  );
}
