"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { track } from "@/lib/analytics";
import { isPrivatePath } from "@/lib/private";
import { warmAgent } from "@/lib/visit";
import { useCallback, useEffect, useRef, useState } from "react";
import { LazyPart } from "@/components/site/LazyPart";
import { useWideScreen } from "./agent-state";
import { AgentTabs } from "./AgentTabs";
import { HIDE_AGENT_EVENT, OPEN_AGENT_EVENT, openAgent, type OpenAgentDetail } from "./events";
import { useBackCloses } from "./phone";

// The panel (and its logic) only downloads the first time someone opens the agent.
const ChatPanel = dynamic(() => import("./ChatPanel").then((m) => m.ChatPanel), { ssr: false });

export type PendingQuestion = { text: string; id: number };

/**
 * Where Dumbledore lives on the written site. There is no chat popup: opened (from the header, or any "ask" button
 * on a page), he takes the left 40% of a wide screen and the site keeps the right 60%, both in use at once. Phones
 * and tablets have no room for that, so he covers the page and Agent · Site tabs switch between the two.
 */
export function ChatLauncher() {
  const pathname = usePathname();
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const [inChat, setInChat] = useState(false); // a chat is under way (opened, not ended): the tabs stay on a phone
  const [pending, setPending] = useState<PendingQuestion | null>(null);
  const [failed, setFailed] = useState(false); // the chat's code didn't load: the page stays whole, and says so
  // The pages between where the visitor came in and where they are, for "go back". Kept here and not in the panel, which
  // only exists from the first time the agent opens: he knew nothing of the pages before that. A page already on the
  // trail cuts it there, so the first page always has nothing behind it.
  const trail = useRef<string[]>([]);
  useEffect(() => {
    const at = trail.current.indexOf(pathname);
    trail.current = at < 0 ? [...trail.current, pathname] : trail.current.slice(0, at + 1);
  }, [pathname]);
  const opener = useRef<HTMLElement | null>(null); // what had keyboard focus when the agent opened

  useEffect(() => {
    const onOpen = (e: Event) => {
      const { question, source } = (e as CustomEvent<OpenAgentDetail>).detail ?? {};
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !active.closest(".agent-sheet")) opener.current = active;
      setLoaded(true);
      setOpen(true);
      setInChat(true);
      track("chat_open", { source: source ?? (question ? "suggested question" : "ask button") });
      if (question) setPending({ text: question, id: Date.now() });
    };
    const onHide = () => setOpen(false);
    window.addEventListener(OPEN_AGENT_EVENT, onOpen);
    window.addEventListener(HIDE_AGENT_EVENT, onHide);
    // Arriving from the 3D page's "Ask Dumbledore" (/?chat=1): open the agent at once. The flag is taken off the
    // address so a reload, or the link shared on, doesn't open it again.
    if (new URLSearchParams(window.location.search).get("chat") === "1") {
      const url = new URL(window.location.href);
      url.searchParams.delete("chat");
      window.history.replaceState(window.history.state, "", url); // Next keeps its own state there: without it, Back changes only the address
      openAgent(undefined, "into the agent");
    }
    return () => {
      window.removeEventListener(OPEN_AGENT_EVENT, onOpen);
      window.removeEventListener(HIDE_AGENT_EVENT, onHide);
    };
  }, []);

  // The stylesheet moves the site aside while he is on screen, and the header reads the same mark (agent-state.ts).
  const admin = isPrivatePath(pathname); // the dashboard and the booking decision page have no visitor chat
  const shown = open && !admin && !failed;
  const wide = useWideScreen();
  const hide = useCallback(() => setOpen(false), []);
  useBackCloses(shown && !wide, hide);
  useEffect(() => {
    if (shown) document.documentElement.dataset.agent = "open";
    else delete document.documentElement.dataset.agent;
    return () => {
      delete document.documentElement.dataset.agent;
    };
  }, [shown]);

  useEffect(() => {
    if (open) warmAgent(); // someone who read for a while before opening the chat: wake the agent if it's been 3+ min
  }, [open]);

  // Put away or ended: keyboard focus goes back to what opened the agent, or to the header's Ask button if that is
  // gone (a page it took the visitor to), instead of falling to the top of the page.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) {
      const back = opener.current?.isConnected ? opener.current : document.querySelector<HTMLElement>("[data-agent-toggle]");
      // After the page behind is no longer inert (ChatPanel.tsx). preventScroll: the agent puts itself away right after
      // it moved the page (on a phone), and focusing an in-page opener would scroll back to it, undoing the move.
      requestAnimationFrame(() => back?.focus({ preventScroll: true }));
    }
    wasOpen.current = open;
  }, [open]);

  if (admin) return null;

  return (
    <>
      {loaded ? (
        <LazyPart what="The chat" onFail={() => setFailed(true)} className="fixed bottom-4 left-4 z-50 max-w-xs shadow-[var(--lift)]">
          <ChatPanel
            open={open}
            onMinimize={hide}
            onEnd={() => {
              setInChat(false);
              setPending(null); // a question still waiting its turn belonged to that chat
            }}
            trail={trail}
            pendingQuestion={pending}
            onPendingHandled={() => setPending(null)}
          />
        </LazyPart>
      ) : null}
      {/* On a phone or tablet, with a chat under way and the site showing: the way back to it. */}
      {inChat && !open && !failed ? (
        <AgentTabs
          view="site"
          onPick={(view) => {
            if (view === "agent") openAgent(undefined, "agent tab");
          }}
          className="fixed bottom-4 left-1/2 z-40 -translate-x-1/2 shadow-[var(--lift)] vp-lg:hidden"
        />
      ) : null}
    </>
  );
}
