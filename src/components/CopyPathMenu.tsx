import {
  autoUpdate,
  FloatingPortal,
  flip,
  offset,
  shift,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from "@floating-ui/react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import { ChevronDown, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { showError } from "../lib/toasts";
import type { Worktree } from "../types";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

/** One thing the copy menu can put on the clipboard. */
interface CopyChoice {
  key: string;
  label: string;
  /** What the clipboard receives. */
  value: string;
}

/** Join a worktree root and a worktree-relative path, without depending on
 * `node:path` (the bundled frontend runs in WebKit, not Node) and without the
 * trailing-slash drift of a naive `${root}/${rel}`. */
export function joinPath(root: string, rel: string): string {
  const base = root.replace(/\/+$/, "");
  const tail = rel.replace(/^\/+/, "");
  return `${base}/${tail}`;
}

/** The copy options for `path` inside `wt`, in menu order:
 *
 * - **Relative path** — `src/main.rs`, as the Changes list already copies.
 * - **Full path** — the absolute location inside this worktree, e.g.
 *   `~/corral/corral/weeding/src/main.rs`.
 *
 * De-duplicated by value: for a worktree with no known root the two collapse
 * to one entry rather than showing a confusing pair of identical choices. */
export function copyChoices(wt: Worktree | null, path: string): CopyChoice[] {
  const choices: CopyChoice[] = [
    { key: "relative", label: "Relative path", value: path },
  ];
  if (wt) {
    choices.push({
      key: "full",
      label: "Full path",
      value: joinPath(wt.path, path),
    });
  }

  const seen = new Set<string>();
  return choices.filter((c) => {
    if (seen.has(c.value)) return false;
    seen.add(c.value);
    return true;
  });
}

async function copy(value: string): Promise<void> {
  try {
    await writeText(value);
  } catch (err) {
    // The plugin rejecting is how a denied permission or a bundled-build
    // capability gap surfaces — never let it vanish into an unhandled
    // promise, or the button just reads as broken.
    showError({ title: "Couldn't copy the path", output: err });
  }
}

/** Per-row "copy path" control for the Changes list: a plain click copies the
 * worktree-relative path (the common case) and the caret opens a menu of the
 * other spellings. The menu closes on outside click, Escape, or a pick, and
 * is keyboard-navigable (arrows, Home/End, Enter/Space).
 *
 * Every handler stops the click from reaching the row underneath — the row is
 * itself clickable and would otherwise open the file's diff. */
export function CopyPathMenu({
  wt,
  path,
}: {
  wt: Worktree | null;
  path: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const choices = copyChoices(wt, path);

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: "bottom-end",
    middleware: [offset(4), flip({ padding: 8 }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "menu" });
  const { getFloatingProps } = useInteractions([dismiss, role]);

  // Reset the highlight each time the menu opens, and move focus into it so
  // the arrow keys work without an extra tab stop.
  useEffect(() => {
    if (!open) return;
    setActive(0);
    // Wait a frame for the portal to mount before focusing.
    const id = requestAnimationFrame(() => menuRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  function choose(index: number): void {
    const choice = choices[index];
    if (!choice) return;
    void copy(choice.value);
    setOpen(false);
  }

  return (
    <>
      {/* A split button: copy (primary action) and the menu caret, sharing one
          pill so they read as one control. Both are real buttons with proper
          labels and hit areas — the caret is a full-height ~20px column next
          to the ~28px copy square, not a 10px glyph jammed under another
          button's edge. The row only shows this whole pill on hover/focus. */}
      <span
        className={clsx(
          "copy-path inline-flex items-stretch overflow-hidden rounded-md border border-transparent",
          open && "border-border bg-text/10",
        )}
      >
        <Tooltip label={`Copy path: ${path}`}>
          <Button
            variant="ghost"
            square
            className="size-6 rounded-r-none p-0 text-muted"
            aria-label={`Copy path: ${path}`}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              void copy(path);
            }}
          >
            <Copy size={12} />
          </Button>
        </Tooltip>
        {/* The floating reference is this caret wrapper, so the menu anchors
            under the caret's trailing edge. `ref` lands on the DOM span. */}
        <Button
          ref={refs.setReference}
          variant="ghost"
          className="h-6 w-5 rounded-l-none p-0 text-muted"
          aria-label={`Copy path options: ${path}`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={(e) => {
            e.stopPropagation();
            e.preventDefault();
            setOpen((v) => !v);
          }}
        >
          <ChevronDown size={11} />
        </Button>
      </span>
      {open && (
        <FloatingPortal>
          <div
            ref={(node) => {
              refs.setFloating(node);
              menuRef.current = node;
            }}
            {...getFloatingProps({
              onPointerDown: (e) => e.stopPropagation(),
              onKeyDown: (e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setOpen(false);
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActive((i) => (i + 1) % choices.length);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((i) => (i - 1 + choices.length) % choices.length);
                } else if (e.key === "Home") {
                  e.preventDefault();
                  setActive(0);
                } else if (e.key === "End") {
                  e.preventDefault();
                  setActive(choices.length - 1);
                } else if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  choose(active);
                }
              },
            })}
            style={floatingStyles}
            tabIndex={-1}
            // Capped to the window (less `shift`'s 8px padding each side): a
            // full path can be longer than the screen is wide, and with no cap
            // the menu grew to fit it and ran off the edge, where `shift` can
            // move a box but never shrink one.
            className="copy-path-menu z-[100] min-w-44 max-w-[min(36rem,calc(100vw-16px))] rounded-md border border-border bg-surface-2 p-1 shadow-[0_4px_16px_rgba(0,0,0,0.45)]"
          >
            {choices.map((choice, i) => (
              <button
                key={choice.key}
                type="button"
                role="menuitem"
                // Keep the row from treating this as its own activation.
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  choose(i);
                }}
                onPointerEnter={() => setActive(i)}
                className={clsx(
                  "copy-path-item flex w-full min-w-0 items-center justify-between gap-3 rounded-sm px-2 py-1 text-left text-label",
                  i === active ? "bg-text/10 text-text" : "text-muted",
                )}
              >
                <span className="shrink-0 whitespace-nowrap">
                  {choice.label}
                </span>
                {/* Truncated from the *start*, so a long path keeps its file
                    name ("…/route/a/get.py") rather than its root ("~/corr…").
                    `direction: rtl` moves the ellipsis to the left; `<bdi>`
                    keeps the path itself reading left to right. */}
                <span className="copy-path-value min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[10px] text-muted/70 [direction:rtl]">
                  <bdi>{choice.value}</bdi>
                </span>
              </button>
            ))}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
