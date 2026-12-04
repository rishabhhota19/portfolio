"use client";

import type { MouseEvent, ReactNode } from "react";
import site from "@/content/site.json";
import { openBooking } from "@/components/chat/events";

/** Before the page's JavaScript has loaded, "Book a call" is a plain email link with the subject filled in; after
 * that, a click opens the booking card instead (components/booking/BookingDialog.tsx). */
export const bookingHref = `mailto:${site.email}?subject=${encodeURIComponent("Call with Rishabh")}`;

export function CalendarIcon({ className = "size-[1.05em]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.5" y="5" width="17" height="15" rx="3" />
      <path d="M3.5 10h17M8.5 3v4M15.5 3v4M9.5 15l2 2 3.5-3.5" />
    </svg>
  );
}

export function SparkleIcon({ className = "size-[1.05em]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
      <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" />
    </svg>
  );
}

export function CubeIcon({ className = "size-[1em]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="M4 7.5l8 4.5 8-4.5M12 12v9" />
    </svg>
  );
}

/** "View detailed docs": a project's own docs page (public/docs), in a new tab so the chat here stays open. */
export function DocsLink({ href, project, className = "" }: { href: string; project: string; className?: string }) {
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener"
      aria-label={`View detailed docs: ${project}`}
      data-umami-event="view_docs"
      data-umami-event-project={project}
      className={`btn-ghost ${className}`}
    >
      <svg viewBox="0 0 24 24" className="size-[1.05em]" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 3.5h8l4 4v13H6zM14 3.5v4h4M9 12h6M9 16h6" />
      </svg>
      View detailed docs
    </a>
  );
}

/** The one filled gold button: "Book a call". `from` says where it was clicked, for Umami. */
export function BookCall({ from, className = "", children = "Book a call" }: { from: string; className?: string; children?: ReactNode }) {
  return (
    <a
      href={bookingHref}
      onClick={(e: MouseEvent) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        openBooking(from);
      }}
      data-umami-event="book_call"
      data-umami-event-from={from}
      className={`btn-primary ${className}`}
    >
      <CalendarIcon />
      {children}
    </a>
  );
}
