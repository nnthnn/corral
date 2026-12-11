import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { matchLabel } from "../lib/find";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

/** The File tab's in-page find bar (DEV-83): a small floating strip over the
 * top-right of the diff/preview body.
 *
 * Purely presentational — the owning view (`FileViewer`) holds the query, the
 * match count and the active index, because it's the one that knows which
 * lines matched and can scroll the active one into view. This renders the
 * controls and owns only the input's own focus/selection.
 *
 * Enter steps forward and Shift+Enter back, matching every other find bar; the
 * buttons do the same for pointer users. Escape closes (the owner also binds
 * it, but handling it here keeps the keypress from bubbling to the app-wide
 * Escape handler that would otherwise close the File tab). */
export function FindBar({
  query,
  count,
  index,
  onQueryChange,
  onStep,
  onClose,
}: {
  query: string;
  count: number;
  index: number;
  onQueryChange: (query: string) => void;
  onStep: (delta: -1 | 1) => void;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  // Focus and select on mount (opening the bar from a selection searches for
  // it, the way editors do), and again whenever the bar is reopened — the
  // owner unmounts it on close, so this is just a mount effect.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  return (
    <search
      className="find-bar absolute top-2 right-3 z-10 flex items-center gap-1 rounded-md border border-border bg-surface py-1 pl-2 pr-1 shadow-lg"
      // Keep clicks inside the bar from starting a drag or bubbling to the
      // body's own handlers.
      onMouseDown={(e) => e.stopPropagation()}
    >
      <input
        ref={inputRef}
        type="text"
        className="find-bar-input w-40 bg-transparent px-1 text-sub outline-none placeholder:text-muted/60"
        placeholder="Find"
        aria-label="Find in file"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onStep(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            // Handled here, then stop it: the app-wide Escape listener would
            // otherwise also close the File tab behind the bar.
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <span
        className="find-bar-count min-w-14 select-none whitespace-nowrap text-right font-mono text-label text-muted"
        // A live region so the count is announced as the query narrows.
        aria-live="polite"
      >
        {query.trim() ? matchLabel(count, index) : ""}
      </span>
      <Tooltip label="Previous match (Shift+Enter)">
        <Button
          variant="ghost"
          square
          className="size-6"
          aria-label="Previous match"
          disabled={count === 0}
          onClick={() => onStep(-1)}
        >
          <ChevronUp size={14} />
        </Button>
      </Tooltip>
      <Tooltip label="Next match (Enter)">
        <Button
          variant="ghost"
          square
          className="size-6"
          aria-label="Next match"
          disabled={count === 0}
          onClick={() => onStep(1)}
        >
          <ChevronDown size={14} />
        </Button>
      </Tooltip>
      <Tooltip label="Close find (Esc)">
        <Button
          variant="ghost"
          square
          className="size-6"
          aria-label="Close find"
          onClick={onClose}
        >
          <X size={14} />
        </Button>
      </Tooltip>
    </search>
  );
}
