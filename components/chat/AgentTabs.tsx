"use client";

export type AgentView = "agent" | "site";

/** Phones and tablets have no room for the agent beside the site, so the two take turns: Agent · Site. Two plain
 * buttons that say which one is showing (aria-pressed), so Tab and Enter work as they look. */
export function AgentTabs({ view, onPick, className = "" }: { view: AgentView; onPick: (view: AgentView) => void; className?: string }) {
  const tab = (name: AgentView, label: string) => (
    <button
      type="button"
      aria-pressed={view === name}
      onClick={() => onPick(name)}
      className={`flex items-center gap-2 rounded-full px-4 py-2 text-sm pointer-coarse:min-h-11 transition-colors duration-300 ${
        view === name ? "bg-accent text-accent-ink" : "text-muted hover:text-ink"
      }`}
    >
      {name === "agent" ? <span className={`size-1.5 rounded-full ${view === name ? "bg-accent-ink" : "bg-accent"}`} aria-hidden /> : null}
      {label}
    </button>
  );
  return (
    <div role="group" aria-label="Show the agent or the site" className={`inline-flex rounded-full border border-rule bg-surface p-1 pointer-coarse:p-0.5 ${className}`}>
      {tab("agent", "Agent")}
      {tab("site", "Site")}
    </div>
  );
}
