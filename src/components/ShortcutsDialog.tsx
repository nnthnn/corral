import { Keyboard, Search, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import {
  chordLabels,
  type ShortcutGroup,
  visibleShortcutGroups,
} from "../lib/shortcuts";
import { useStore } from "../store";
import { Button } from "./Button";
import { Highlight } from "./Highlight";
import { Keycaps } from "./Keycaps";
import { Tooltip } from "./Tooltip";

function close(): void {
  useStore.setState({ shortcutsOpen: false });
}

/** Every keyboard shortcut on one sheet, grouped by where you'd use it, with
 * a filter. Opened with Ctrl/Cmd+/ or the palette's "Keyboard shortcuts". */
export function ShortcutsDialog() {
  const open = useStore((s) => s.shortcutsOpen);
  const ref = useDialogRef(open);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");

  // A fresh sheet each time it opens: no filter left from the last look.
  // The dialog stays mounted while closed, so this runs on the transition.
  // It must run after `useDialogRef`'s layout effect (declared above, so it
  // does): focus can't land in a dialog until `showModal()` has opened it.
  useLayoutEffect(() => {
    if (!open) return;
    setQuery("");
    inputRef.current?.focus();
  }, [open]);

  const needle = query.trim().toLowerCase();
  const groups = visibleShortcutGroups(query);
  const columns = [0, 1].map((c) => groups.filter((g) => g.column === c));

  return (
    <dialog
      ref={ref}
      id="shortcuts-dialog"
      aria-labelledby="shortcuts-title"
      // Escape fires `cancel` before `close`; close from it explicitly so the
      // sheet never relies on the browser's default dialog dismissal.
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClose={close}
      // A click on the ::backdrop targets the dialog element itself.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="flex max-h-[80vh] flex-col overflow-hidden">
        <header className="flex items-center gap-2.5 px-5 pt-4 pb-3">
          <Keyboard size={16} className="shrink-0 text-muted" aria-hidden />
          <h2 id="shortcuts-title" className="flex-1">
            Keyboard shortcuts
          </h2>
          <Tooltip label="Close (Esc)">
            <Button
              variant="ghost"
              square
              className="size-6"
              aria-label="Close"
              onClick={close}
            >
              <X size={14} />
            </Button>
          </Tooltip>
        </header>
        <div className="mx-5 mb-3 flex items-center gap-2 rounded-md border border-border bg-bg px-2.5 focus-within:border-primary">
          <Search size={14} className="shrink-0 text-muted" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            aria-label="Filter shortcuts"
            placeholder="Filter shortcuts"
            autoComplete="off"
            spellCheck={false}
            // The dialog's own input rule and the global focus ring would
            // draw a second field inside the box; the box is the field (its
            // border shows focus), so the input itself is bare.
            className="w-full border-0 bg-transparent px-0 py-1.5 text-body text-text placeholder:text-muted focus:outline-none focus-visible:shadow-none"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">
          {groups.length === 0 ? (
            <p role="status" className="m-0 py-3 text-sub text-muted">
              No shortcut matches “{query.trim()}”.
            </p>
          ) : needle ? (
            // Filtered, the matches read as one list: two short columns
            // would scatter a handful of rows across the sheet.
            <div className="flex flex-col">
              {groups.map((g) => (
                <Group key={g.name} group={g} needle={needle} />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-x-8">
              {columns.map((col) => (
                <div key={col[0]?.name ?? "empty"} className="min-w-0">
                  {col.map((g) => (
                    <Group key={g.name} group={g} needle="" />
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}

function Group({ group, needle }: { group: ShortcutGroup; needle: string }) {
  return (
    <section aria-label={group.name} className="pt-3 first:pt-0">
      <h3 className="m-0 border-b border-border pb-1 text-label font-semibold uppercase tracking-wide text-muted">
        {group.name}
      </h3>
      <ul className="m-0 list-none p-0">
        {group.shortcuts.map((s) => (
          <li key={s.label} className="flex items-center gap-3 py-1.5">
            <div className="min-w-0 flex-1">
              <div className="text-body text-text">
                <Highlight text={s.label} needle={needle} />
              </div>
              {s.note && <div className="text-sub text-muted">{s.note}</div>}
            </div>
            <Keycaps keys={chordLabels(s.keys)} strong />
          </li>
        ))}
      </ul>
    </section>
  );
}
