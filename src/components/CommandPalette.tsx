import clsx from "clsx";
import {
  FolderGit2,
  FolderPlus,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  Search,
  Settings,
  Square,
  Ticket,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { selectWorktree } from "../lib/actions";
import { agentButtonLabel, startAgent, stopAgent } from "../lib/agent-actions";
import { loadAll } from "../lib/data";
import { addProject, openNewProjectDialog } from "../lib/projects";
import { invoke } from "../lib/tauri";
import { useTicketSource } from "../lib/tickets";
import { showError } from "../lib/toasts";
import { togglePin } from "../lib/worktrees";
import { currentWt, useStore } from "../store";
import type { Worktree } from "../types";
import {
  isUnregistered,
  orderedWorktreeIds,
  worktreeTitle,
  wtId,
} from "../utils";
import { Highlight } from "./Highlight";

type GlobalActionId =
  | "settings"
  | "refresh"
  | "add-project"
  | "new-project"
  | "linear";

type ActionId =
  | GlobalActionId
  | "start-agent"
  | "stop-agent"
  | "stop-run"
  | "toggle-pin";

interface Action {
  kind: "action";
  id: ActionId;
  label: string;
  Icon: typeof Settings;
}

type Item = { kind: "worktree"; wt: Worktree } | Action;

/** Global actions the palette offers after the worktree list — kept to ones
 * with no required arguments, so a single Enter is all any of them needs. */
const ACTIONS: (Omit<Action, "label"> & { id: GlobalActionId })[] = [
  { kind: "action", id: "settings", Icon: Settings },
  { kind: "action", id: "refresh", Icon: RefreshCw },
  { kind: "action", id: "add-project", Icon: FolderPlus },
  {
    kind: "action",
    id: "new-project",
    Icon: FolderGit2,
  },
  {
    kind: "action",
    id: "linear",
    Icon: Ticket,
  },
];

/** The actions as the palette lists them, with the ticket action named for the
 * source it would actually open. */
function actionsFor(ticketLabel: string): Action[] {
  const labels: Record<GlobalActionId, string> = {
    settings: "Settings",
    refresh: "Refresh",
    "add-project": "Add project",
    "new-project": "New project",
    linear: ticketLabel,
  };
  return ACTIONS.map((action) => ({ ...action, label: labels[action.id] }));
}

/** Actions on the selected worktree, so the agent can be started or stopped
 * (and a Run stopped) from any tab, not only from the pane that shows it, and
 * the row pinned without finding it in the sidebar. Process actions are
 * offered only when they'd do something: Stop while running, Start while
 * not, nothing for a folder with no git worktree to run in. Pin/Unpin is
 * offered for any selected worktree, a broken folder included, as the row's
 * own pin button is.
 *
 * Pure: the facts come in as booleans the palette subscribes to, so the offer
 * moves while the palette is open (an agent that starts or exits under it)
 * instead of being a snapshot from when it opened. */
function worktreeActions(
  wt: Worktree | null | undefined,
  procs: {
    agentRunning: boolean;
    agentStarting: boolean;
    runRunning: boolean;
    pinned: boolean;
  },
): Action[] {
  if (!wt) return [];
  const pin: Action = {
    kind: "action",
    id: "toggle-pin",
    label: procs.pinned ? "Unpin worktree" : "Pin worktree",
    Icon: procs.pinned ? PinOff : Pin,
  };
  if (isUnregistered(wt)) return [pin];
  const out: Action[] = [];
  if (procs.agentRunning) {
    out.push({
      kind: "action",
      id: "stop-agent",
      label: "Stop agent",
      Icon: Square,
    });
  } else if (!procs.agentStarting) {
    out.push({
      kind: "action",
      id: "start-agent",
      label: agentButtonLabel(wt),
      Icon: Play,
    });
  }
  if (procs.runRunning) {
    out.push({
      kind: "action",
      id: "stop-run",
      label: "Stop run",
      Icon: Square,
    });
  }
  out.push(pin);
  return out;
}

function close(): void {
  useStore.setState({ paletteOpen: false });
}

function runAction(id: ActionId): void {
  const wt = currentWt(useStore.getState());
  if (id === "start-agent") {
    if (wt) void startAgent(wt);
  } else if (id === "stop-agent") {
    if (wt) void stopAgent(wtId(wt));
  } else if (id === "stop-run") {
    if (wt)
      invoke("stop_run", { key: wtId(wt) }).catch((err) =>
        showError(`Run wouldn't stop: ${err}`),
      );
  } else if (id === "toggle-pin") {
    if (wt) togglePin(wtId(wt));
  } else if (id === "settings") useStore.setState({ settingsOpen: true });
  else if (id === "refresh") loadAll();
  else if (id === "add-project") void addProject();
  else if (id === "new-project") openNewProjectDialog();
  else if (id === "linear") useStore.setState({ linearDialogOpen: true });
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

/** Type-ahead command palette (Ctrl/Cmd+K): jump to any worktree or fire a
 * small set of global actions. Opened/closed via `paletteOpen` in the store,
 * so the global shortcut hook and any button can drive it without owning its
 * query/highlight state (which resets on each open). */
export function CommandPalette() {
  const open = useStore((s) => s.paletteOpen);
  const worktrees = useStore((s) => s.worktrees);
  const projects = useStore((s) => s.projects);
  const projectOrder = useStore((s) => s.settings.project_order);
  const pinnedOrder = useStore((s) => s.settings.pinned_worktrees);
  // The selected worktree and the three facts its actions read, each as a
  // boolean: the `run` map is replaced on every streamed output chunk, so
  // subscribing to the map would rebuild the whole list per chunk to read one
  // flag. A boolean only changes when the answer does.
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
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const q = query.trim().toLowerCase();

  const source = useTicketSource();
  const ticketLabel =
    source.kind === "github"
      ? "Attach GitHub issue"
      : source.kind === "linear"
        ? "Attach Linear ticket"
        : "Attach ticket";
  const items = useMemo<Item[]>(() => {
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
    const matchedWorktrees = flat
      .filter((wt) => matchesWorktree(wt, q))
      .map((wt) => ({ kind: "worktree", wt }) as const);
    // The selected worktree's own actions lead the global ones: they're the
    // reason to reach for the palette from a tab that doesn't show them.
    const matchedActions = [
      ...worktreeActions(selected, {
        agentRunning,
        agentStarting,
        runRunning,
        pinned,
      }),
      ...actionsFor(ticketLabel),
    ].filter((action) => action.label.toLowerCase().includes(q));
    return [...matchedWorktrees, ...matchedActions];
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
  ]);

  // Reset the query/highlight and focus the input each time the palette opens.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  // Keep the highlighted row in view while arrowing through the list. Only the
  // item rows carry a `data-active` attribute (the "No matches." placeholder
  // doesn't), so `rows[activeIndex]` maps 1:1 onto `items`.
  useEffect(() => {
    if (!open) return;
    const rows = listRef.current?.querySelectorAll("[data-active]");
    rows?.[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  if (!open) return null;

  function select(item: Item): void {
    if (item.kind === "worktree") selectWorktree(wtId(item.wt));
    else runAction(item.id);
    close();
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, items.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = items[Math.min(activeIndex, items.length - 1)];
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
      className="fixed inset-0 z-50 flex justify-center bg-black/40 pt-24"
      onMouseDown={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="flex max-h-[70vh] w-[min(560px,90vw)] flex-col overflow-hidden rounded-md border border-border bg-surface text-text shadow-lg"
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
            placeholder="Jump to a worktree…"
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
        <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {items.length === 0 && (
            <li className="px-2 py-2 text-sub text-muted">No matches.</li>
          )}
          {items.map((item, i) => {
            const isActive = i === activeIndex;
            if (item.kind === "worktree") {
              const wt = item.wt;
              return (
                <li key={wtId(wt)} data-active={isActive}>
                  <button
                    type="button"
                    className={clsx(
                      "flex w-full cursor-pointer items-baseline gap-2 rounded-sm px-2 py-2 text-left",
                      isActive ? "bg-surface-2" : "bg-transparent",
                    )}
                    onMouseEnter={() => setActiveIndex(i)}
                    onClick={() => select(item)}
                  >
                    <span className="shrink-0 text-label text-muted">
                      <Highlight text={wt.project} needle={q} />
                    </span>
                    <span className="min-w-0 truncate text-body font-semibold">
                      <Highlight text={worktreeTitle(wt)} needle={q} />
                    </span>
                  </button>
                </li>
              );
            }
            return (
              <li key={item.id} data-active={isActive}>
                <button
                  type="button"
                  className={clsx(
                    "flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-2 text-left",
                    isActive ? "bg-surface-2" : "bg-transparent",
                  )}
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => select(item)}
                >
                  <item.Icon size={14} className="shrink-0 text-muted" />
                  <span className="text-body">
                    <Highlight text={item.label} needle={q} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="flex items-center gap-3 border-t border-border px-3 py-1.5 text-label text-muted">
          <span>↑↓ navigate</span>
          <span>↵ open</span>
          <span>esc close</span>
        </div>
      </div>
    </div>
  );
}
