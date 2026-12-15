import { CircleX, RotateCw, TriangleAlert, X } from "lucide-react";
import { useState } from "react";
import type { PaneError } from "../store";
import { Button } from "./Button";
import { DetailsToggle, ErrorOutput } from "./ErrorDetails";
import { Tooltip } from "./Tooltip";

interface FillProps {
  error: PaneError;
  /** The pane's own retry, already matched to `error.retry`. */
  onRetry?: () => void;
  onDismiss: () => void;
}

interface Props extends FillProps {
  /** Label for the retry, named for what it does ("Stop again"). */
  retryLabel?: string;
}

function Mark({ kind, size }: { kind: PaneError["kind"]; size: number }) {
  return kind === "warning" ? (
    <TriangleAlert size={size} aria-hidden className="flex-none text-warning" />
  ) : (
    <CircleX size={size} aria-hidden className="flex-none text-danger" />
  );
}

/** A failure in this pane, shown under its toolbar until dismissed or
 * retried: the same parts as a toast (title, line, details, one retry),
 * pinned where the user is looking instead. */
export function PaneErrorBanner({
  error,
  onRetry,
  retryLabel = "Try again",
  onDismiss,
}: Props) {
  const [open, setOpen] = useState(false);
  return (
    <div
      role={error.kind === "error" ? "alert" : "status"}
      className="flex-none border-b border-border bg-surface py-2 pl-3.5 pr-2.5"
    >
      <div className="flex items-center gap-2.5">
        <Mark kind={error.kind} size={14} />
        <div className="min-w-0 flex-1 truncate text-body">
          <span className="font-medium">{error.title}</span>
          {error.detail && (
            <span className="text-muted"> · {error.detail}</span>
          )}
        </div>
        {error.output && (
          <DetailsToggle open={open} onToggle={() => setOpen(!open)} />
        )}
        {onRetry && (
          <Button className="flex-none gap-1.5 py-1 px-2.5" onClick={onRetry}>
            <RotateCw size={13} />
            {retryLabel}
          </Button>
        )}
        <Tooltip label="Dismiss">
          <Button
            variant="ghost"
            square
            className="flex-none size-6 p-0 text-muted"
            aria-label="Dismiss"
            onClick={onDismiss}
          >
            <X size={13} />
          </Button>
        </Tooltip>
      </div>
      {error.output && open && (
        <ErrorOutput text={error.output} className="mt-2 ml-6" />
      )}
    </div>
  );
}

/** A failure that *is* the pane's content (its log didn't load): fills the
 * log area rather than sitting over an empty one. */
export function PaneErrorFill({ error, onRetry, onDismiss }: FillProps) {
  const [open, setOpen] = useState(false);
  return (
    <div
      role={error.kind === "error" ? "alert" : "status"}
      className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 overflow-y-auto bg-bg px-8 text-center"
    >
      <Mark kind={error.kind} size={18} />
      <p className="text-body font-medium">{error.title}</p>
      {error.detail && <p className="text-sub text-muted">{error.detail}</p>}
      <div className="mt-1 flex items-center gap-3">
        {onRetry && (
          <Button className="gap-1.5 py-1 px-2.5" onClick={onRetry}>
            <RotateCw size={13} />
            Try again
          </Button>
        )}
        {error.output && (
          <DetailsToggle open={open} onToggle={() => setOpen(!open)} />
        )}
        <button
          type="button"
          className="text-[12.5px] text-muted hover:text-text"
          onClick={onDismiss}
        >
          Dismiss
        </button>
      </div>
      {error.output && open && (
        <ErrorOutput
          text={error.output}
          className="mt-1 w-full max-w-lg text-left"
        />
      )}
    </div>
  );
}
