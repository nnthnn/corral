import { CircleX, type LucideIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useId } from "react";

/** The shared layout inside a `<dialog>`: a head (title, and what the dialog
 * acts on), a body, one place for an error, and a footer with the main
 * buttons on the right and anything secondary on the left. Every dialog
 * built on it reads the same way, so a user learns where to look once. */
export function DialogFrame({
  title,
  subject,
  onSubmit,
  error,
  secondary,
  actions,
  children,
}: {
  title: string;
  /** What the dialog acts on: a worktree's title and project, a project's
   * path. Omitted when it acts on nothing yet (a new project). */
  subject?: ReactNode;
  onSubmit: (e: FormEvent) => void;
  error?: string | null;
  /** Left of the footer, apart from the main buttons (Remove project…). */
  secondary?: ReactNode;
  /** Right of the footer: Cancel, then the main button. */
  actions: ReactNode;
  children: ReactNode;
}) {
  return (
    <form onSubmit={onSubmit} className="dialog-frame">
      <header className="px-5 pt-[18px]">
        <h2>{title}</h2>
        {subject && (
          // Every part truncates, so a long project name can't widen the
          // dialog and push the footer's buttons off its edge.
          <div className="mt-1 flex min-w-0 items-baseline gap-2 overflow-hidden whitespace-nowrap text-sub text-muted [&>*]:min-w-0 [&>*]:truncate">
            {subject}
          </div>
        )}
      </header>
      <div className="flex flex-col gap-4 px-5 pt-4 pb-[18px]">{children}</div>
      {error && (
        <p className="error flex items-start gap-2 px-5 pb-3.5" role="alert">
          <CircleX size={14} className="mt-[3px] shrink-0" aria-hidden />
          <span>{error}</span>
        </p>
      )}
      <menu>
        {secondary && <span className="mr-auto flex">{secondary}</span>}
        {actions}
      </menu>
    </form>
  );
}

/** A labelled control with its help text underneath, instead of folded into
 * the label: the label stays short enough to scan, and the help reads as
 * help. `children` renders the control from the props that tie it to both
 * (`id` for the label, `aria-describedby` for the help). */
export function Field({
  label,
  optional,
  help,
  children,
}: {
  label: string;
  optional?: boolean;
  help?: ReactNode;
  children: (control: {
    id: string;
    "aria-describedby": string | undefined;
  }) => ReactNode;
}) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <label
        htmlFor={id}
        className="flex-row items-baseline gap-0 font-medium text-text"
      >
        {label}
        {optional && (
          <span className="ml-1.5 font-normal text-muted">Optional</span>
        )}
      </label>
      {children({ id, "aria-describedby": helpId })}
      {help && (
        <p id={helpId} className="field-help">
          {help}
        </p>
      )}
    </div>
  );
}

/** A labelled list of what a destructive action removes or keeps. */
export function FactGroup({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5" aria-label={label}>
      <h3 className="m-0 text-label font-semibold uppercase tracking-wide text-muted">
        {label}
      </h3>
      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">{children}</ul>
    </section>
  );
}

export type FactTone = "danger" | "warning" | "success" | "muted" | "text";

const TONE_CLASS: Record<FactTone, string> = {
  danger: "text-danger",
  warning: "text-warning",
  success: "text-success",
  muted: "text-muted",
  text: "text-text",
};

/** One line of a `FactGroup`: an icon in the line's tone, the fact, and an
 * optional note under it. */
export function Fact({
  Icon,
  tone,
  note,
  muted,
  children,
}: {
  Icon: LucideIcon;
  tone: FactTone;
  note?: ReactNode;
  /** Draws the fact itself muted: a footnote-level item (notes, title). */
  muted?: boolean;
  children: ReactNode;
}) {
  return (
    <li className="fact flex items-start gap-2.5 text-body leading-snug">
      <Icon
        size={14}
        className={`mt-[3px] shrink-0 ${TONE_CLASS[tone]}`}
        aria-hidden
      />
      <div className="min-w-0">
        <div className={muted ? "text-muted" : "text-text"}>{children}</div>
        {note && <div className="mt-0.5 text-sub text-muted">{note}</div>}
      </div>
    </li>
  );
}

/** A `FactGroup` line that's a choice: a checkbox in the icon's place, the
 * fact as its label, and a note under it. */
export function CheckFact({
  checked,
  onChange,
  note,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="fact">
      <label className="checkbox-row text-body leading-snug">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>
          {children}
          {note && (
            <span className="mt-0.5 block text-sub text-muted">{note}</span>
          )}
        </span>
      </label>
    </li>
  );
}
