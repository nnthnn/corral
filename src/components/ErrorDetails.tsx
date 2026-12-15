import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import { ChevronDown, ChevronRight, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

/** "Show details" / "Hide details", for raw error output kept out of the
 * sentence. Shared by toasts and in-pane errors. */
export function DetailsToggle({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      className="inline-flex items-center gap-0.5 text-[12.5px] text-muted hover:text-text"
      onClick={onToggle}
    >
      {open ? (
        <ChevronDown size={12} aria-hidden />
      ) : (
        <ChevronRight size={12} aria-hidden />
      )}
      {open ? "Hide details" : "Show details"}
    </button>
  );
}

/** Raw error output, monospaced, with a Copy button. */
export function ErrorOutput({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <div
      className={clsx(
        "relative rounded-sm border border-border bg-bg",
        className,
      )}
    >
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
