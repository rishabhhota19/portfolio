"use client";

import { useEffect, useRef, type RefObject } from "react";

// What a phone needs from the chat that a laptop doesn't: a keyboard that slides over the page, and a Back button that
// has to close what covers the screen.

/** The keyboard is on the screen (a phone, a tablet): putting the cursor in a field pops it up over half of the page. */
export const keyboardOnScreen = () => window.matchMedia("(pointer: coarse)").matches;

/**
 * Keeps a full-screen sheet in the part of the screen the keyboard leaves free. An iPhone slides its keyboard over the
 * page without resizing it, so a sheet pinned to the window's edges loses its question field behind the keys; only the
 * visual viewport says what is still in sight. The height is written on the element, so nothing re-renders, and the
 * sheet's own `short:` rules (app/globals.css) then drop what doesn't fit. A pinch zoom shrinks that viewport too, and
 * is left alone.
 */
export function useKeyboardFit(sheet: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    const view = window.visualViewport;
    const el = sheet.current;
    if (!active || !view || !el) return;
    const clear = () => {
      for (const side of ["top", "bottom", "height"]) el.style.removeProperty(side);
    };
    const fit = () => {
      const keyboard = view.scale < 1.02 && window.innerHeight - view.height > 80;
      if (!keyboard) return clear();
      el.style.setProperty("top", `${view.offsetTop}px`);
      el.style.setProperty("bottom", "auto");
      el.style.setProperty("height", `${view.height}px`);
    };
    fit();
    view.addEventListener("resize", fit);
    view.addEventListener("scroll", fit);
    return () => {
      view.removeEventListener("resize", fit);
      view.removeEventListener("scroll", fit);
      clear();
    };
  }, [sheet, active]);
}

// The chat's own step in the tab's history while it covers the page. The rest of the entry stays Next's (its router
// ignores an entry without its own fields), and no address is passed, so nobody counts it as a page view.
const MARK = "agentOverPage";
/** The chat covers the page and has its own step in the history. */
export const marked = () => Boolean((window.history.state as Record<string, unknown> | null)?.[MARK]);

/**
 * Dumbledore is about to move the visitor while his chat covers the page: the chat's step becomes the page he goes to,
 * so closing the chat keeps them there and Back leads to where they were. Says whether there was such a step.
 */
export function giveUpStep(): boolean {
  if (!marked()) return false;
  window.history.replaceState({ ...window.history.state, [MARK]: undefined }, "");
  return true;
}

/**
 * Back closes the chat where it covers the page, as it does in any app. Without this the button moved the page behind
 * the chat, unseen, or left the site and took the conversation with it. Closed any other way, the step is taken back
 * out, so Back never has to be pressed twice.
 */
export function useBackCloses(covering: boolean, close: () => void) {
  const was = useRef(false);
  const leaving = useRef(false); // the Back on its way is ours, taking the step out
  const covers = useRef(covering);
  const onClose = useRef(close);
  useEffect(() => {
    covers.current = covering;
    onClose.current = close;
  }, [covering, close]);

  useEffect(() => {
    if (covering && !was.current) {
      if (!marked()) window.history.pushState({ ...window.history.state, [MARK]: true }, "");
    } else if (!covering && was.current && marked()) {
      leaving.current = true;
      window.history.back();
    }
    was.current = covering;
  }, [covering]);

  useEffect(() => {
    const onPop = () => {
      const ours = leaving.current;
      leaving.current = false;
      if (!covers.current) return;
      if (!ours) onClose.current();
      else if (!marked()) window.history.pushState({ ...window.history.state, [MARK]: true }, ""); // opened again meanwhile
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
}
