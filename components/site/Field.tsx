import { useId, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from "react";

// One form field for every form on the site (the chat's "Share your details", the booking card). The label stays on
// screen above the box: a placeholder alone vanishes once typing starts. The border (--field) and the placeholder
// (--muted) meet the contrast minimums in every theme, and keyboard focus shows the site's focus ring (globals.css).
// On a phone the words are 16 px: an iPhone zooms the whole page in on a field with smaller ones, and stays zoomed.

type Own = { label: string; optional?: boolean; className?: string };

const box =
  "mt-1 w-full rounded-xl border border-field bg-paper px-3.5 py-2.5 text-sm pointer-coarse:text-base text-ink transition-colors duration-300 placeholder:text-muted focus:border-accent";

function Labelled({ id, label, optional, className = "", children }: Own & { id: string; children: ReactNode }) {
  return (
    <div className={className}>
      <label htmlFor={id} className="block text-xs font-medium text-ink">
        {label}
        {optional ? <span className="font-normal text-muted"> (optional)</span> : null}
      </label>
      {children}
    </div>
  );
}

export function Field({ label, optional, className, ...input }: Own & Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "id">) {
  const id = useId();
  return (
    <Labelled id={id} label={label} optional={optional} className={className}>
      <input id={id} className={box} {...input} />
    </Labelled>
  );
}

/** The same field, several lines tall. */
export function TextField({ label, optional, className, ...area }: Own & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "className" | "id">) {
  const id = useId();
  return (
    <Labelled id={id} label={label} optional={optional} className={className}>
      <textarea id={id} className={box} {...area} />
    </Labelled>
  );
}
