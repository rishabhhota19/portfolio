"use client";

import { useEffect, useState } from "react";
import { ChatPanel, tellHost } from "./ChatPanel";
import type { PendingQuestion } from "./ChatLauncher";
import { visitToken } from "@/lib/visit";

/** What the page that hosts the chat may tell it (checked to come from this site's own origin). */
type HostMessage = { source: "into-the-agent"; type: "ask"; question?: string } | { source: "into-the-agent"; type: "page"; path: string };

/**
 * Dumbledore for the 3D page (/agent-embed, shown in an iframe at /3d): the same chat as everywhere else on the site,
 * so the bot check, the limits and the agent are untouched, filling a small window the 3D page draws. It tells that
 * page where Dumbledore wants to go (ChatPanel → tellHost) and the page warps there; the page tells it which chamber
 * the visitor is in, and may hand it a question to ask.
 */
export function EmbeddedAgent() {
  const [page, setPage] = useState("/3d");
  const [pending, setPending] = useState<PendingQuestion | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = "descent"; // the descent keeps its own teal-on-navy (app/globals.css)
    const onMessage = (e: MessageEvent<HostMessage>) => {
      if (e.origin !== window.location.origin || e.data?.source !== "into-the-agent") return;
      if (e.data.type === "ask") setPending({ text: e.data.question ?? "", id: Date.now() });
      else if (e.data.type === "page" && /^\/[a-z0-9\-/#]*$/i.test(e.data.path)) setPage(e.data.path);
    };
    window.addEventListener("message", onMessage);
    tellHost({ source: "dumbledore", type: "ready" });
    // The 3D page has no bot check of its own, so a visit that began there has no token until this frame asks for one.
    // It is saved with the visit the two share, and that page's own pings and report carry it from then on.
    void visitToken();
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <ChatPanel
      embedded
      open
      pagePath={page}
      onMinimize={() => tellHost({ source: "dumbledore", type: "minimize" })}
      onEnd={() => setPending(null)}
      pendingQuestion={pending?.text ? pending : null}
      onPendingHandled={() => setPending(null)}
    />
  );
}
