import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  Copy,
  Info,
  type LucideIcon,
  TriangleAlert,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  clearToasts,
  dismissToast,
  pauseToasts,
  resumeToasts,
  TOAST_MS,
} from "../lib/toasts";
import { type Toast, type ToastKind, useStore } from "../store";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

/** How many toasts show at once; older ones fold into "N earlier". */
export const VISIBLE_TOASTS = 3;

const KIND: Record<ToastKind, { icon: LucideIcon; tone: string }> = {
  error: { icon: CircleX, tone: "text-danger" },
  warning: { icon: TriangleAlert, tone: "text-warning" },
  info: { icon: Info, tone: "text-muted" },
  success: { icon: CircleCheck, tone: "text-success" },
};

/** Renders the toast stack pushed via `lib/toasts.ts`, newest at the bottom.
 * Mounted once in `App.tsx` alongside the other always-mounted overlays. */
export function ToastHost() {
  const toasts = useStore((s) => s.toasts);
  if (toasts.length === 0) return null;
  return <ToastStack toasts={toasts} />;
}

function ToastStack({ toasts }: { toasts: Toast[] }) {
  const [showAll, setShowAll] = useState(false);
  const hidden = showAll ? 0 : Math.max(0, toasts.length - VISIBLE_TOASTS);
  // Unmounting (the last toast dismissed under the pointer) never fires
  // `mouseleave`, so let the timers go here too.
  useEffect(() => resumeToasts, []);
  return (
    <section
      aria-label="Notifications"
      className="toast-host fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-[min(360px,calc(100vw-2rem))] max-h-[calc(100vh-5rem)] overflow-y-auto"
      onMouseEnter={pauseToasts}
      onMouseLeave={resumeToasts}
    >
      {toasts.length > 1 && (
        <div className="flex items-center justify-between px-1 text-[12px] text-muted">
          {hidden > 0 || showAll ? (
            <button
              type="button"
              className="hover:text-text"
              onClick={() => setShowAll(!showAll)}
            >
              {showAll ? "Show fewer" : `${hidden} earlier`}
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            className="hover:text-text"
            onClick={clearToasts}
          >
            Clear all
          </button>
        </div>
      )}
      {toasts.slice(hidden).map((t) => (
        <ToastCard key={t.id} toast={t} />
      ))}
    </section>
  );
}

function ToastCard({ toast: t }: { toast: Toast }) {
  const selectedId = useStore((s) => s.selectedId);
  const [showOutput, setShowOutput] = useState(false);
  const { icon: Icon, tone } = KIND[t.kind];
  const ms = TOAST_MS[t.kind];
  const subject =
    t.subject && t.subject !== selectedId
      ? t.subject.replace("/", " / ")
      : null;
  return (
    <div
      role={t.kind === "error" ? "alert" : "status"}
      className="toast relative flex gap-2.5 overflow-hidden rounded-md border border-border bg-surface py-2.5 pl-3 pr-2.5"
    >
      <Icon
        size={15}
        aria-hidden
        className={clsx("flex-none", tone, subject ? "mt-[19px]" : "mt-0.5")}
      />
      <div className="min-w-0 flex-1">
        {subject && (
          <div className="mb-0.5 truncate text-[11.5px] text-muted">
            {subject}
          </div>
        )}
        <div className="text-[13.5px] font-medium leading-snug [overflow-wrap:anywhere]">
          {t.title}
          {t.count > 1 && (
            <span className="ml-1.5 font-mono text-[12px] font-normal text-muted">
              ×{t.count}
            </span>
          )}
        </div>
        {t.detail && (
          <div className="mt-0.5 text-[13px] leading-snug text-muted [overflow-wrap:anywhere]">
            {t.detail}
          </div>
        )}
        {t.output && showOutput && <Output text={t.output} />}
        {(t.action || t.output) && (
          <div className="mt-2 flex items-center gap-3">
            {t.action && (
              <Button
                className="py-1 px-2.5 text-[12.5px]"
                onClick={() => {
                  t.action?.run();
                  dismissToast(t.id);
                }}
              >
                {t.action.label}
              </Button>
            )}
            {t.output && (
              <button
                type="button"
                aria-expanded={showOutput}
                className="inline-flex items-center gap-0.5 text-[12.5px] text-muted hover:text-text"
                onClick={() => setShowOutput(!showOutput)}
              >
                {showOutput ? (
                  <ChevronDown size={12} aria-hidden />
                ) : (
                  <ChevronRight size={12} aria-hidden />
                )}
                {showOutput ? "Hide details" : "Show details"}
              </button>
            )}
          </div>
        )}
      </div>
      <Tooltip label="Dismiss">
        <Button
          variant="ghost"
          square
          className="flex-none size-5 p-0 text-muted"
          aria-label="Dismiss"
          onClick={() => dismissToast(t.id)}
        >
          <X size={13} />
        </Button>
      </Tooltip>
      {ms != null && (
        // Restarts on a repeat (`count` changes) like the timer does.
        <div
          key={t.count}
          aria-hidden
          className="toast-timer absolute bottom-0 left-0 h-0.5 bg-border"
          style={{ animationDuration: `${ms}ms` }}
        />
      )}
    </div>
  );
}

function Output({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative mt-2 rounded-sm border border-border bg-bg">
      <pre className="max-h-40 overflow-auto py-2 pl-2.5 pr-8 font-mono text-[11.5px] leading-normal text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">
        {text}
      </pre>
      <Tooltip label={copied ? "Copied" : "Copy"}>
        <Button
          variant="ghost"
          square
          className="absolute top-1 right-1 size-5 p-0 text-muted"
          aria-label="Copy details"
          onClick={() => {
            writeText(text).then(
              () => setCopied(true),
              () => {},
            );
          }}
        >
          <Copy size={12} />
        </Button>
      </Tooltip>
    </div>
  );
}
