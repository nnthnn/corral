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
import clsx from "clsx";
import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

/** One app the "Open with" menu can launch. */
export interface OpenChoice {
  /** Stable id, stored as the remembered pick. */
  key: string;
  label: string;
  /** The `editor_command`/`terminal_command` value the launcher commands
   * take. */
  command: string;
}

/** DOM id for one menu item. Namespaced by group, because a terminal and an
 * editor can share a `key`. */
const itemId = (kind: "editor" | "terminal", key: string) =>
  `open-with-${kind}-${key}`;

export interface OpenChoiceGroup {
  label: string;
  kind: "editor" | "terminal";
  choices: OpenChoice[];
}

/** Split button: the main half launches `current` into the worktree, the caret
 * opens a menu of every choice. Mirrors `CopyPathMenu`'s floating plumbing so
 * menus in the app behave the same (outside-click/Escape dismiss, arrow keys,
 * portal out of `overflow: hidden` ancestors).
 *
 * Deliberately does **not** close on hover-out: the surrounding header row is
 * also a window drag region, and a menu that vanishes mid-reach is worse than
 * one dismissed by a click. */
export function OpenWithMenu({
  groups,
  current,
  currentKind,
  onPick,
  className,
}: {
  groups: OpenChoiceGroup[];
  /** The choice the main half launches — always one of `groups`' entries. */
  current: OpenChoice | null;
  /** Which group `current` belongs to. Two apps in different groups can share
   * a key, so the highlight has to match both — and the main half needs it to
   * report its own kind on pick. */
  currentKind: "editor" | "terminal";
  /** Called for both the main half and a menu pick. The `kind` is the group
   * the choice came from, passed explicitly rather than inferred by the caller:
   * a key can appear in either group, and the main half's kind says nothing
   * about which group a menu pick belonged to. */
  onPick: (choice: OpenChoice, kind: "editor" | "terminal") => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  // Flattened with each entry's group, so the arrow-key index and the drawn
  // order are the same list.
  const flat = groups.flatMap((g) =>
    g.choices.map((choice) => ({ choice, kind: g.kind })),
  );
  const isCurrent = (choice: OpenChoice, kind: "editor" | "terminal") =>
    choice.key === current?.key &&
    (currentKind === undefined || kind === currentKind);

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

  // Highlight whatever the main half would launch, so opening the menu and
  // pressing Enter does exactly what clicking the main half does.
  // `current`/`currentKind` are read only for this initial highlight;
  // re-running as they change would fight the arrow keys.
  // biome-ignore lint/correctness/useExhaustiveDependencies: initial highlight only
  useEffect(() => {
    if (!open) return;
    let index = -1;
    for (const [i, entry] of flat.entries()) {
      if (isCurrent(entry.choice, entry.kind)) {
        index = i;
        break;
      }
    }
    setActive(index >= 0 ? index : 0);
    const id = requestAnimationFrame(() => menuRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  function choose(choice: OpenChoice, kind: "editor" | "terminal"): void {
    onPick(choice, kind);
    setOpen(false);
  }

  if (!current) return null;

  return (
    <>
      <span
        className={clsx(
          "open-with inline-flex items-stretch overflow-hidden rounded-md",
          open && "bg-surface-2",
          className,
        )}
      >
        <Tooltip label={`Open in ${current.label}`}>
          <Button
            variant="ghost"
            className="gap-1.5 rounded-r-none px-2 py-1 text-sub"
            aria-label={`Open in ${current.label}`}
            onClick={() => onPick(current, currentKind)}
          >
            <span className="whitespace-nowrap">{current.label}</span>
          </Button>
        </Tooltip>
        <Button
          ref={refs.setReference}
          variant="ghost"
          className="w-5 rounded-l-none px-0 text-muted"
          aria-label="Choose app to open in"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown size={11} />
        </Button>
      </span>
      {open && (
        <FloatingPortal>
          <div
            // Same role `useRole` applies at runtime, declared here so the
            // `aria-activedescendant` below is a child of a menu.
            role="menu"
            ref={(node) => {
              refs.setFloating(node);
              menuRef.current = node;
            }}
            {...getFloatingProps({
              onKeyDown: (e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setOpen(false);
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActive((i) => (i + 1) % flat.length);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((i) => (i - 1 + flat.length) % flat.length);
                } else if (e.key === "Home") {
                  e.preventDefault();
                  setActive(0);
                } else if (e.key === "End") {
                  e.preventDefault();
                  setActive(flat.length - 1);
                } else if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  const entry = flat[active];
                  if (entry) choose(entry.choice, entry.kind);
                }
              },
            })}
            style={floatingStyles}
            tabIndex={-1}
            // The arrow keys move the *highlight*, not DOM focus, so the menu
            // has to say which item that is or a screen reader reads none of
            // it. Ids are namespaced by kind: two groups can share a key.
            aria-activedescendant={
              flat[active]
                ? itemId(flat[active].kind, flat[active].choice.key)
                : undefined
            }
            className="open-with-menu z-[100] min-w-52 rounded-md border border-border bg-surface-2 p-1 shadow-[0_4px_16px_rgba(0,0,0,0.45)]"
          >
            {groups.map((group) => (
              <div key={group.kind} className="open-with-group">
                <div className="px-2 pt-1.5 pb-1 text-[10px] uppercase tracking-wide text-muted/70">
                  {group.label}
                </div>
                {group.choices.map((choice) => {
                  const index = flat.findIndex(
                    (e) => e.choice === choice && e.kind === group.kind,
                  );
                  const isSelected = isCurrent(choice, group.kind);
                  return (
                    <button
                      key={choice.key}
                      type="button"
                      role="menuitem"
                      // Not a Tab stop: the menu is one focusable element that
                      // tracks the highlight with `aria-activedescendant`, and
                      // Tab should leave the menu rather than walk its items.
                      // A mouse click still focuses the item, so a mutated
                      // click closes the menu on pick.
                      tabIndex={-1}
                      id={itemId(group.kind, choice.key)}
                      // Omitted (not `false`) when unselected —
                      // `aria-current="false"` still renders as an attribute.
                      aria-current={isSelected ? "true" : undefined}
                      onMouseEnter={() => setActive(index)}
                      // No manual focus restore: floating-ui's focus manager
                      // already returns focus to the reference caret when the
                      // menu closes, so doing it here only re-focused an
                      // already-focused element.
                      onClick={() => choose(choice, group.kind)}
                      className={clsx(
                        "open-with-item flex w-full items-center justify-between gap-3 rounded-sm px-2 py-1 text-left text-label",
                        index === active
                          ? "bg-text/10 text-text"
                          : "text-muted",
                      )}
                    >
                      <span className="whitespace-nowrap">{choice.label}</span>
                      {isSelected && (
                        <span className="font-mono text-[10px] text-muted/70">
                          current
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
