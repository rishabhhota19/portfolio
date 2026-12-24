"use client";

import { Component, type ReactNode } from "react";
import site from "@/content/site.json";

type Props = { what: string; className?: string; onFail?: () => void; children: ReactNode };

/**
 * Round a part whose code loads on demand (the chat, the booking card): if that download fails, or the part breaks,
 * only it is replaced, by a line and a way on, and the page the visitor is reading stays. The error still goes to
 * Sentry, as the page-wide screen (app/global-error.tsx) would have sent it.
 */
export class LazyPart extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    import("@/lib/sentry-client").then(({ captureException }) => captureException(error)).catch(() => {});
    this.props.onFail?.();
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className={`rounded-3xl border border-rule bg-surface p-5 text-sm ${this.props.className ?? ""}`}>
        <p>
          {this.props.what} didn&apos;t load. Reload the page, or{" "}
          <a className="text-accent underline" href={`mailto:${site.email}`}>
            email me
          </a>
          .
        </p>
        <button type="button" className="btn-ghost mt-4 !text-sm" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
