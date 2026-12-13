import clsx from "clsx";
import { CircleCheck, CircleX } from "lucide-react";
import type { ReactNode } from "react";

/** The one toolbar shape every tab pane uses (Agent, Run, Setup): what the
 * pane's process is doing on the left, labelled actions on the right, 40px
 * tall. Shared so the three can't drift apart in height or spacing — they
 * used to be three hand-built rows that only happened to agree. */
export function PaneToolbar({
  className,
  state,
  children,
}: {
  /** Extra class for the row, for tests to find it by. Don't style a pane's
   * row through it: the point of this component is one shape for all. */
  className?: string;
  /** Left side: usually a `PaneState`. */
  state?: ReactNode;
  /** Right side: the pane's buttons. */
  children?: ReactNode;
}) {
  return (
    <div
      className={clsx(
        "pane-toolbar flex h-10 shrink-0 items-center gap-2.5 border-b border-border px-3",
        className,
      )}
    >
      {state && (
        <div className="flex min-w-0 items-center gap-2 text-sub">{state}</div>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {children}
      </div>
    </div>
  );
}

/** The size every toolbar button takes, so the three panes' buttons can't
 * drift apart one level below the row itself. */
export const PANE_BUTTON = "gap-1.5 px-2.5 py-1 text-sub";

export type PaneTone = "running" | "ok" | "failed" | "idle";

/** A pane toolbar's left side: a mark for how things stand, a short state,
 * and the command it's about, in mono ("pnpm install"). */
export function PaneState({
  tone,
  text,
  command,
}: {
  tone: PaneTone;
  text: string;
  command?: string | null;
}) {
  return (
    <span
      className="pane-state inline-flex min-w-0 items-center gap-2"
      data-tone={tone}
    >
      {tone === "running" ? (
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-full bg-success shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-success)_25%,transparent)]"
        />
      ) : tone === "ok" ? (
        <CircleCheck size={14} aria-hidden className="shrink-0 text-success" />
      ) : tone === "failed" ? (
        <CircleX size={14} aria-hidden className="shrink-0 text-danger" />
      ) : (
        <span
          aria-hidden
          className="size-[7px] shrink-0 rounded-full border-[1.5px] border-muted"
        />
      )}
      <span className="min-w-0 truncate">
        <span className={tone === "idle" ? "text-muted" : "text-text"}>
          {text}
        </span>
        {/* The command is the first thing a narrow pane truncates, so it
            carries its full text as a native title (plain text, not a
            control: the tooltip convention allows it). */}
        {command && (
          <span className="font-mono text-muted" title={command}>
            {" "}
            · {command}
          </span>
        )}
      </span>
    </span>
  );
}
