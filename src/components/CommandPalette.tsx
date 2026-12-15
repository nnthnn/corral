import clsx from "clsx";
import {
  Code,
  FolderGit2,
  FolderPlus,
  Pencil,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  Search,
  Settings,
  Square,
  SquareTerminal,
  Ticket,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { selectWorktree } from "../lib/actions";
import { agentButtonLabel, startAgent, stopAgent } from "../lib/agent-actions";
import { loadAll } from "../lib/data";
import { openIn, openWithTargets } from "../lib/open-with";
import { addProject, openNewProjectDialog } from "../lib/projects";
import { invoke } from "../lib/tauri";
import { useTicketSource } from "../lib/tickets";
import { showError } from "../lib/toasts";
import { openDeleteDialog, togglePin } from "../lib/worktrees";
import { currentWt, useStore, visibleWorktreeIds } from "../store";
import type { Worktree } from "../types";
import {
  isUnregistered,
  orderedWorktreeIds,
  shortcutLabel,
  worktreeTitle,
  wtId,
} from "../utils";
import { Highlight } from "./Highlight";
import {
  AgentStateMark,
  useWorktreeMarks,
  WorktreeStateMark,
} from "./WorktreeRow";

interface Action {
  kind: "action";
  /** Stable React key, unique within the palette. */
  key: string;
  label: string;
  Icon: typeof Settings;
  /** A global shortcut that does the same, shown beside the label. */
  keys?: string[];
  run: () => void;
}

type Item = { kind: "worktree"; wt: Worktree } | Action;

interface Section {
  key: "this" | "worktrees" | "app";
  label: string;
  /** Muted text beside the label: the selected worktree's name. */
  detail?: string;
  items: Item[];
}

/** App-wide actions — kept to ones with no required arguments, so a single
 * Enter is all any of them needs. The ticket action is named for the source
 * it would actually open. */
function appActions(ticketLabel: string): Action[] {
  return [
    {
      kind: "action",
      key: "settings",
      label: "Settings",
      Icon: Settings,
      keys: [shortcutLabel(",")],
      run: () => useStore.setState({ settingsOpen: true }),
    },
    {
      kind: "action",
      key: "ticket",
      label: ticketLabel,
      Icon: Ticket,
      run: () => useStore.setState({ linearDialogOpen: true }),
    },
    {
      kind: "action",
      key: "add-project",
      label: "Add project",
      Icon: FolderPlus,
      run: () => void addProject(),
    },
    {
      kind: "action",
      key: "new-project",
      label: "New project",
      Icon: FolderGit2,
      run: openNewProjectDialog,
    },
    {
      kind: "action",
      key: "refresh",
      label: "Refresh",
      Icon: RefreshCw,
      run: () => void loadAll(),
    },
  ];
}

/** Actions on the selected worktree, so it can be worked on from any tab, not
 * only from the pane or row that shows each control. Process actions are
 * offered only when they'd do something: Stop while running, Start while
 * not, nothing for a folder with no git worktree to run in (nor Rename, which
 * renames its branch). Pin, Open and Remove are offered for a broken folder
 * too, as its sidebar row offers them.
 *
 * Pure: the facts come in as values the palette subscribes to, so the offer
 * moves while the palette is open (an agent that starts or exits under it)
 * instead of being a snapshot from when it opened. */
function worktreeActions(
  wt: Worktree | null | undefined,
  facts: {
    agentRunning: boolean;
    agentStarting: boolean;
    runRunning: boolean;
    pinned: boolean;
    openTargets: ReturnType<typeof openWithTargets>;
  },
): Action[] {
  if (!wt) return [];
  const id = wtId(wt);
  const broken = isUnregistered(wt);
  const out: Action[] = [];
  if (!broken) {
    if (facts.agentRunning) {
      out.push({
        kind: "action",
        key: "stop-agent",
        label: "Stop agent",
        Icon: Square,
        run: () => void stopAgent(id),
      });
    } else if (!facts.agentStarting) {
      out.push({
        kind: "action",
        key: "start-agent",
        label: agentButtonLabel(wt),
        Icon: Play,
        run: () => void startAgent(wt),
      });
    }
    if (facts.runRunning) {
      out.push({
        kind: "action",
        key: "stop-run",
        label: "Stop run",
        Icon: Square,
        run: () =>
          invoke("stop_run", { key: id }).catch((err) =>
            showError({ title: "Run didn't stop", subject: id, output: err }),
          ),
      });
    }
  }
  out.push({
    kind: "action",
    key: "toggle-pin",
    label: facts.pinned ? "Unpin worktree" : "Pin worktree",
    Icon: facts.pinned ? PinOff : Pin,
    run: () => togglePin(id),
  });
  if (!broken) {
    out.push({
      kind: "action",
      key: "rename",
      label: "Rename worktree…",
      Icon: Pencil,
      run: () => useStore.setState({ renameTarget: wt }),
    });
  }
  const { editor, terminal } = facts.openTargets;
  if (editor) {
    out.push({
      kind: "action",
      key: "open-editor",
      label: `Open in ${editor.label}`,
      Icon: Code,
      run: () => openIn(wt, editor, "editor"),
    });
  }
  if (terminal) {
    out.push({
      kind: "action",
      key: "open-terminal",
      label: `Open in ${terminal.label}`,
      Icon: SquareTerminal,
      run: () => openIn(wt, terminal, "terminal"),
    });
  }
  out.push({
    kind: "action",
    key: "remove",
    label: "Remove worktree…",
    Icon: X,
    run: () => openDeleteDialog(wt),
  });
  return out;
}

function close(): void {
  useStore.setState({ paletteOpen: false });
}

/** Match the same fields the sidebar filter does, so palette behavior doesn't
 * surprise anyone who already filters the sidebar the same way. */
function matchesWorktree(wt: Worktree, q: string): boolean {
  if (!q) return true;
  return (
    wt.project.toLowerCase().includes(q) ||
    worktreeTitle(wt).toLowerCase().includes(q) ||
    wt.feature.toLowerCase().includes(q) ||
    wt.branch.toLowerCase().includes(q)
  );
}

/** One worktree row: the same agent mark, PR or line counts, and pin as its
 * sidebar row, so the palette reads like the sidebar it jumps around. */
function PaletteWorktreeRow({
  wt,
  needle,
  pinned,
  shortcut,
}: {
  wt: Worktree;
  needle: string;
  pinned: boolean;
  shortcut: number | undefined;
}) {
  const marks = useWorktreeMarks(wt);
  return (
    <>
      <AgentStateMark mark={marks.agent} exitLabel={marks.exitLabel} />
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="min-w-0 truncate text-body font-medium">
          <Highlight text={worktreeTitle(wt)} needle={needle} />
        </span>
        <span className="shrink-0 text-label text-muted">
          <Highlight text={wt.project} needle={needle} />
        </span>
        {pinned && (
          <Pin
            size={11}
            className="shrink-0 self-center text-muted"
            aria-label="Pinned"
          />
        )}
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <WorktreeStateMark marks={marks} />
        {shortcut !== undefined && (
          <Keys keys={[shortcutLabel(String(shortcut))]} />
        )}
      </span>
    </>
  );
}

function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="flex items-center gap-1">
      {keys.map((k) => (
        <kbd
          key={k}
          className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-sm border border-border bg-bg px-1 font-mono text-label text-muted"
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}

/** Type-ahead command palette (Ctrl/Cmd+K): jump to any worktree or act on
 * one. Three sections: the selected worktree's actions, every worktree (in
 * sidebar order), and app-wide actions. With nothing typed the selected
 * worktree's actions lead, since they're the reason to open the palette from
 * a tab that doesn't show them; once you type, worktrees lead, since a query
 * is most often a jump. Opened/closed via `paletteOpen` in the store, so the
 * global shortcut hook and any button can drive it without owning its
 * query/highlight state (which resets on each open). */
export function CommandPalette() {
  const open = useStore((s) => s.paletteOpen);
  const worktrees = useStore((s) => s.worktrees);
  const projects = useStore((s) => s.projects);
  const projectOrder = useStore((s) => s.settings.project_order);
  const pinnedOrder = useStore((s) => s.settings.pinned_worktrees);
  // The selected worktree and the facts its actions read, each as a boolean:
  // the `run` map is replaced on every streamed output chunk, so subscribing
  // to the map would rebuild the whole list per chunk to read one flag. A
  // boolean only changes when the answer does.
  const selected = useStore((s) => (s.paletteOpen ? currentWt(s) : null));
  const selectedId = selected ? wtId(selected) : null;
  const agentRunning = useStore(
    (s) => !!selectedId && !!s.sessions.get(selectedId)?.running,
  );
  const agentStarting = useStore(
    (s) => !!selectedId && s.startingIds.has(selectedId),
  );
  const runRunning = useStore(
    (s) => !!selectedId && !!s.run.get(selectedId)?.running,
  );
  const pinned = !!selectedId && pinnedOrder.includes(selectedId);
  const editorCommand = useStore((s) => s.settings.editor_command);
  const terminalCommand = useStore((s) => s.settings.terminal_command);
  const openWithEditor = useStore((s) => s.settings.open_with_editor);
  const openWithTerminal = useStore((s) => s.settings.open_with_terminal);
  // `Ctrl+1–9` follows the sidebar's *visible* rows (its filter included),
  // which can differ from the palette's full list — so the numbers come from
  // the same source as the shortcut, not from the row's position here.
  // Joined to a string so the selector's result compares by value.
  const shortcutIds = useStore((s) =>
    visibleWorktreeIds(s).slice(0, 9).join("\n"),
  );
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const optionId = (i: number) => `${listId}-option-${i}`;

  const q = query.trim().toLowerCase();

  const source = useTicketSource();
  const ticketLabel =
    source.kind === "github"
      ? "Attach GitHub issue"
      : source.kind === "linear"
        ? "Attach Linear ticket"
        : "Attach ticket";
  const sections = useMemo<Section[]>(() => {
    // Flatten worktrees into the same order the sidebar renders (pinned,
    // then custom project order, then the worktrees array order within each
    // project).
    const byId = new Map(worktrees.map((wt) => [wtId(wt), wt]));
    const flat: Worktree[] = orderedWorktreeIds(
      worktrees,
      projects,
      projectOrder,
      { pinned: pinnedOrder },
    ).flatMap((id) => byId.get(id) ?? []);
    // Defensive: a worktree whose project isn't in `projects` (shouldn't
    // happen once loaded, but don't drop it if it ever does).
    for (const wt of worktrees) {
      if (!flat.includes(wt)) flat.push(wt);
    }
    const matches = (a: Action) => a.label.toLowerCase().includes(q);
    const openTargets = openWithTargets({
      editor_command: editorCommand,
      terminal_command: terminalCommand,
      open_with_editor: openWithEditor,
      open_with_terminal: openWithTerminal,
    });
    const own: Section = {
      key: "this",
      label: "This worktree",
      detail: selected ? worktreeTitle(selected) : undefined,
      items: worktreeActions(selected, {
        agentRunning,
        agentStarting,
        runRunning,
        pinned,
        openTargets,
      }).filter(matches),
    };
    const jump: Section = {
      key: "worktrees",
      label: "Worktrees",
      items: flat
        .filter((wt) => matchesWorktree(wt, q))
        .map((wt) => ({ kind: "worktree", wt }) as const),
    };
    const app: Section = {
      key: "app",
      label: "App",
      items: appActions(ticketLabel).filter(matches),
    };
    return (q ? [jump, own, app] : [own, jump, app]).filter(
      (sec) => sec.items.length > 0,
    );
  }, [
    worktrees,
    projects,
    projectOrder,
    pinnedOrder,
    q,
    ticketLabel,
    selected,
    agentRunning,
    agentStarting,
    runRunning,
    pinned,
    editorCommand,
    terminalCommand,
    openWithEditor,
    openWithTerminal,
  ]);
  const items = sections.flatMap((sec) => sec.items);
  // Where each section starts in `items`, for Tab / Shift+Tab.
  const sectionStarts: number[] = [];
  let offset = 0;
  for (const sec of sections) {
    sectionStarts.push(offset);
    offset += sec.items.length;
  }
  const shortcuts = new Map(
    shortcutIds
      .split("\n")
      .filter(Boolean)
      .map((id, i) => [id, i + 1]),
  );

  // Reset the query/highlight and focus the input each time the palette opens.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  // Keep the highlighted row in view while arrowing through the list. Only the
  // item rows carry a `data-active` attribute (section headings and the "No
  // matches." placeholder don't), so `rows[activeIndex]` maps 1:1 onto
  // `items`.
  useEffect(() => {
    if (!open) return;
    const rows = listRef.current?.querySelectorAll("[data-active]");
    rows?.[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  if (!open) return null;

  // The list can shrink under the highlight without a keystroke (a worktree
  // removed while the palette is open), so clamp here rather than trust
  // every path that changes `items` to reset it: `aria-activedescendant`
  // must always name an option that exists.
  const active = Math.min(activeIndex, Math.max(items.length - 1, 0));

  function select(item: Item): void {
    // Close first: an action that opens a dialog (Rename, Remove) or Settings
    // shouldn't have the palette's backdrop over it, even for a frame.
    close();
    if (item.kind === "worktree") selectWorktree(wtId(item.wt));
    else item.run();
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex(Math.min(active + 1, items.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex(Math.max(active - 1, 0));
    } else if (e.key === "Tab") {
      // Jump between sections, wrapping; focus stays in the input.
      e.preventDefault();
      if (sectionStarts.length === 0) return;
      let current = 0;
      for (const [i, start] of sectionStarts.entries()) {
        if (start <= active) current = i;
      }
      const n = sectionStarts.length;
      const next = (current + (e.shiftKey ? n - 1 : 1)) % n;
      setActiveIndex(sectionStarts[next]);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = items[active];
      if (item) select(item);
    } else if (e.key === "Escape") {
      e.preventDefault();
      // Stop the global Escape handler (settings/tab close) from also firing.
      e.stopPropagation();
      close();
    }
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the backdrop is a click-outside-to-close target, not a focusable control — the dialog inside it carries the real role
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-24"
      onMouseDown={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="flex max-h-[70vh] w-[min(560px,90vw)] flex-col overflow-hidden rounded-md border border-border bg-surface text-text"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* `py-1.5` (with a matching reduced input padding) leaves room for
            the global 4px focus ring — without it the ring is drawn flush
            against the dialog's top edge and `overflow-hidden` clips its top. */}
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
          <Search size={16} className="shrink-0 text-muted" />
          <input
            ref={inputRef}
            type="text"
            placeholder="Jump to a worktree or run a command"
            aria-label="Jump to a worktree or run a command"
            // The combobox pattern: focus stays here while arrows move the
            // highlight, and `aria-activedescendant` tells a screen reader
            // which option that is, as if focus had moved to it.
            role="combobox"
            aria-expanded={items.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={
              items.length > 0 ? optionId(active) : undefined
            }
            autoComplete="off"
            spellCheck={false}
            className="w-full bg-transparent py-1 text-body text-text placeholder:text-muted focus:outline-none"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              // Typing reshuffles the list — drop back to the top so the
              // highlight never points past the newly-filtered items.
              setActiveIndex(0);
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        {/* "No matches." sits outside the listbox (which may only hold
            options and groups) as a status, so it's announced as you type. */}
        {items.length === 0 && (
          <p role="status" className="m-0 px-3.5 py-3.5 text-sub text-muted">
            No matches.
          </p>
        )}
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Results"
          hidden={items.length === 0}
          className="min-h-0 flex-1 overflow-y-auto p-1.5"
        >
          {sections.map((sec, secIndex) => (
            // biome-ignore lint/a11y/useSemanticElements: a listbox's sections are `role="group"` by the ARIA listbox pattern; a <fieldset> is a form-control grouping and isn't allowed inside one.
            <div
              key={sec.key}
              role="group"
              aria-labelledby={`${listId}-${sec.key}`}
            >
              <div className="flex items-baseline gap-2 px-2 pt-2 pb-1 text-label font-semibold uppercase tracking-wide text-muted">
                {/* The group is named by its label alone: the worktree
                 * name beside it is a reminder, not part of the name. */}
                <span id={`${listId}-${sec.key}`}>{sec.label}</span>
                {sec.detail && (
                  <span className="min-w-0 truncate font-normal normal-case tracking-normal">
                    {sec.detail}
                  </span>
                )}
              </div>
              {sec.items.map((item, n) => {
                const i = sectionStarts[secIndex] + n;
                const isActive = i === active;
                return (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard use goes through the combobox input (arrows, Enter), which keeps focus; options are never focused, so a key handler here would never fire.
                  // biome-ignore lint/a11y/useFocusableInteractive: in the combobox pattern options are reached by the input's aria-activedescendant, never focused; making them focusable would let focus leave the input.
                  <div
                    key={item.kind === "worktree" ? wtId(item.wt) : item.key}
                    id={optionId(i)}
                    role="option"
                    aria-selected={isActive}
                    data-active={isActive}
                    className={clsx(
                      "flex w-full cursor-pointer items-center gap-2.5 rounded-sm px-2 py-1.5 text-left",
                      isActive ? "bg-surface-2" : "bg-transparent",
                    )}
                    // Keep focus in the input, where the keyboard works.
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(i)}
                    onClick={() => select(item)}
                  >
                    {item.kind === "worktree" ? (
                      <PaletteWorktreeRow
                        wt={item.wt}
                        needle={q}
                        pinned={pinnedOrder.includes(wtId(item.wt))}
                        shortcut={shortcuts.get(wtId(item.wt))}
                      />
                    ) : (
                      <>
                        <span className="inline-flex size-5.5 shrink-0 items-center justify-center text-muted">
                          <item.Icon size={14} aria-hidden />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-body">
                          <Highlight text={item.label} needle={q} />
                        </span>
                        {item.keys && <Keys keys={item.keys} />}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="flex items-center gap-3.5 border-t border-border px-3 py-1.5 text-label text-muted">
          <span className="flex items-center gap-1.5">
            <Keys keys={["↑", "↓"]} />
            move
          </span>
          <span className="flex items-center gap-1.5">
            <Keys keys={["↵"]} />
            open
          </span>
          <span className="flex items-center gap-1.5">
            <Keys keys={["⇥"]} />
            next section
          </span>
          <span className="flex items-center gap-1.5">
            <Keys keys={["esc"]} />
            close
          </span>
        </div>
      </div>
    </div>
  );
}
