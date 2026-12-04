"use client";

import { useState, type FormEvent } from "react";
import site from "@/content/site.json";
import { Field, TextField } from "@/components/site/Field";

export type LeadDetails = {
  name: string;
  email: string;
  company: string;
  role: string;
  phone: string;
  note: string;
};

type Props = {
  onSubmit: (lead: LeadDetails) => Promise<string | null>; // null = sent; otherwise what to tell the visitor
  onCancel: () => void;
};

export function LeadForm({ onSubmit, onCancel }: Props) {
  const [state, setState] = useState<"idle" | "sending" | "error">("idle");
  const [problem, setProblem] = useState("");

  async function handle(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const lead: LeadDetails = {
      name: String(data.get("name") ?? "").trim(),
      email: String(data.get("email") ?? "").trim(),
      company: String(data.get("company") ?? "").trim(),
      role: String(data.get("role") ?? "").trim(),
      phone: String(data.get("phone") ?? "").trim(),
      note: String(data.get("note") ?? "").trim(),
    };
    setState("sending");
    const error = await onSubmit(lead);
    if (error !== null) {
      setProblem(error);
      setState("error");
    }
  }

  return (
    <form onSubmit={handle} aria-labelledby="lead-title" className="space-y-3 rounded-3xl border border-rule bg-surface p-5">
      <p id="lead-title" className="font-serif text-xl leading-tight">
        Share your details
      </p>
      <p className="text-xs text-muted">Mr. Hota gets an email with your note and a short summary of this chat.</p>
      <div className="grid grid-cols-2 gap-3">
        {/* Focus lands here when the form opens: the button that opened it is gone. */}
        <Field label="Your name" name="name" required maxLength={80} autoComplete="name" autoFocus />
        <Field
          label="Work email"
          name="email"
          required
          type="email"
          maxLength={120}
          pattern="[^@\s]+@[^@\s]+\.[^@\s]+"
          title="An email address like name@company.com"
          placeholder="name@company.com"
          autoComplete="email"
        />
        <Field label="Company" optional name="company" maxLength={80} autoComplete="organization" />
        <Field label="Role you're hiring for" optional name="role" maxLength={80} />
        <Field
          label="Phone"
          optional
          name="phone"
          type="tel"
          maxLength={30}
          pattern="[+0-9\s().\-]*"
          title="Digits, spaces and + ( ) - only"
          autoComplete="tel"
          className="col-span-2"
        />
      </div>
      <TextField label="Anything he should know?" optional name="note" maxLength={600} rows={2} />
      {state === "error" ? (
        <p className="text-xs text-accent" role="alert">
          {problem || `Couldn't send that — please email ${site.email} directly.`}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <button type="button" onClick={onCancel} className="label px-3 py-2 hover:text-ink">
          Cancel
        </button>
        <button
          type="submit"
          disabled={state === "sending"}
          className="rounded-full bg-accent px-4 py-2 text-sm text-accent-ink disabled:opacity-60"
        >
          {state === "sending" ? "Sending…" : "Send to Mr. Hota"}
        </button>
      </div>
    </form>
  );
}
