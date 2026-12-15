import { writeText } from "@tauri-apps/plugin-clipboard-manager";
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
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  clearToasts,
  dismissToast,
  pauseToasts,
  resumeToasts,
  TOAST_MS,
  VISIBLE_TOASTS,
} from "../lib/toasts";
import { type Toast, type ToastKind, useStore } from "../store";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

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
  const dialog = useOpenDialog();
  if (toasts.length === 0) return null;
  const stack = <ToastStack toasts={toasts} />;
  // A modal `<dialog>` sits in the top layer, above any z-index, and makes
  // the rest of the page inert. Inside it, the stack stays visible and
  // clickable (a dialog's own failure toasts land while it's open). It is
  // `fixed`, so it keeps its corner either way.
  return dialog ? createPortal(stack, dialog) : stack;
}

/** The topmost open `<dialog>`, if any, kept current as dialogs open and
 * close. */
function useOpenDialog(): HTMLDialogElement | null {
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useEffect(() => {
    const read = () => {
      const open = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
      setDialog(open.length > 0 ? open[open.length - 1] : null);
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributeFilter: ["open"],
    });
    return () => observer.disconnect();
  }, []);
  return dialog;
}

function ToastStack({ toasts }: { toasts: Toast[] }) {
  const [showAll, setShowAll] = useState(false);
  const hidden = showAll ? 0 : Math.max(0, toasts.length - VISIBLE_TOASTS);
  const ref = useRef<HTMLElement>(null);
  // Unmounting (the last toast dismissed under the pointer) never fires
  // `mouseleave`, so let the timers go here too.
  useEffect(() => resumeToasts, []);
  // Once nothing is folded there's nothing to show all of; fold again by
  // default so the next burst doesn't arrive already expanded.
  useEffect(() => {
    if (toasts.length <= VISIBLE_TOASTS) setShowAll(false);
  }, [toasts.length]);
  // The newest toast is at the bottom, so keep the bottom in view when the
  // stack outgrows the window (showing all, or a new toast arriving).
  const count = toasts.length;
  useEffect(() => {
    const el = ref.current;
    if (el && showAll && count > VISIBLE_TOASTS) el.scrollTop = el.scrollHeight;
  }, [showAll, count]);
  return (
    <section
      ref={ref}
      aria-label="Notifications"
      className="toast-host fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-[min(360px,calc(100vw-2rem))] max-h-[calc(100vh-5rem)] overflow-y-auto"
      onMouseEnter={pauseToasts}
      onMouseLeave={resumeToasts}
    >
      {toasts.length > 1 && (
        // Sticky, so the controls stay reachable when the stack scrolls.
        <div className="sticky top-0 z-10 flex items-center justify-between rounded-sm bg-bg px-1 py-0.5 text-[12px] text-muted">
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
      className="toast relative flex gap-2 overflow-hidden rounded-md border border-border bg-surface py-2.5 pl-3 pr-2.5"
    >
      <div className="min-w-0 flex-1">
        {subject && (
          <div className="mb-0.5 truncate pl-[25px] text-[11.5px] text-muted">
            {subject}
          </div>
        )}
        <div className="flex gap-2.5 text-[13.5px] font-medium leading-snug">
          {/* One title line tall, so the icon centres on the first line at
           * any font size, wrapped or not. */}
          <span className="flex h-[1lh] flex-none items-center">
            <Icon size={15} aria-hidden className={tone} />
          </span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {t.title}
            {t.count > 1 && (
              <span className="ml-1.5 font-mono text-[12px] font-normal text-muted">
                ×{t.count}
              </span>
            )}
          </span>
        </div>
        {/* Everything below lines up with the title: icon (15) + gap (10). */}
        <div className="pl-[25px]">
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
          className="toast-timer absolute bottom-0 left-0 h-0.5 w-full bg-border"
          style={{ animationDuration: `${ms}ms` }}
        />
      )}
    </div>
  );
}

function Output({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);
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
