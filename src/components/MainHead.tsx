import {
  Code2,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Square,
  StepForward,
  Terminal,
  Ticket,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { usePrChecksPolling } from "../hooks/usePrChecksPolling";
import {
  agentButtonLabel,
  openTerminal,
  openZed,
  startAgent,
  stopAgent,
} from "../lib/agent-actions";
import {
  githubFor,
  githubHeadline,
  githubPrHint,
  openGithubSettings,
} from "../lib/github";
import { prRecordKnown, resolvePr } from "../lib/pr";
import { toggleSetting } from "../lib/settings";
import { useTicketSource } from "../lib/tickets";
import { openDeleteDialog, openRenameDialog } from "../lib/worktrees";
import { currentWt, useStore } from "../store";
import type { Worktree } from "../types";
import { worktreeTitle, wtId } from "../utils";
import { Button } from "./Button";
import { PrStatusBadge } from "./PrStatusBadge";
import { toggleSidebar } from "./Sidebar";
import { Tooltip } from "./Tooltip";

const HEADER_CLASS =
  "main-head flex items-center gap-3 py-2 px-4 border-b border-border bg-surface h-12";

function toggleChanges(): void {
  toggleSetting(
    "changes_collapsed",
    !useStore.getState().settings.changes_collapsed,
  );
}

/** Lives permanently in the main column's header — unlike the changes-pane
 * toggle, the sidebar has no chrome of its own once collapsed, so this is
 * the only way to reopen it (and stays put rather than moving to wherever
 * the sidebar's edge happens to be). */
function SidebarToggle() {
  const sidebarCollapsed = useStore((s) => s.settings.sidebar_collapsed);
  return (
    <Tooltip
      label={`${sidebarCollapsed ? "Show" : "Hide"} sidebar`}
      placement="bottom"
    >
      <Button
        variant="ghost"
        square
        aria-label="Toggle sidebar"
        onClick={toggleSidebar}
      >
        {sidebarCollapsed ? (
          <PanelLeftOpen size={16} />
        ) : (
          <PanelLeftClose size={16} />
        )}
      </Button>
    </Tooltip>
  );
}

function ChangesToggle() {
  const changesCollapsed = useStore((s) => s.settings.changes_collapsed);
  return (
    <Tooltip
      label={`${changesCollapsed ? "Show" : "Hide"} changes pane`}
      placement="bottom"
    >
      <Button
        variant="ghost"
        square
        aria-label="Toggle changes pane"
        onClick={toggleChanges}
      >
        {changesCollapsed ? (
          <PanelRightOpen size={16} />
        ) : (
          <PanelRightClose size={16} />
        )}
      </Button>
    </Tooltip>
  );
}

export function MainHead() {
  const wt = useStore(currentWt);
  const sessions = useStore((s) => s.sessions);
  const id = wt ? wtId(wt) : null;

  if (!wt || !id) {
    return (
      <header className={HEADER_CLASS} data-tauri-drag-region>
        <SidebarToggle />
        {/* `ml-auto` keeps this clear of the traffic lights on macOS when the
            sidebar is collapsed: the header's `padding-left` (styles.css's
            `has-macos-overlay.sidebar-collapsed .main-head`) pushes
            `SidebarToggle` right, and without `ml-auto` this button would
            drift back under them. */}
        <div className="ml-auto">
          <ChangesToggle />
        </div>
      </header>
    );
  }

  const running = sessions.get(id)?.running ?? false;

  return <MainHeadActions wt={wt} id={id} running={running} />;
}

/** A small warning icon in the header when GitHub's PR features can't work
 * for this worktree and `gh` is the reason — missing, signed out, or broken.
 *
 * There's no PR button here to disable (the PR tab simply never appears), so
 * without this the failure has no home in the worktree's own chrome: the user
 * sees a branch with a remote and no PR tab, and nothing says why (DEV-69).
 * The sidebar's PR state can't carry it either — that's the background poll's
 * cache, which is empty precisely when the read fails.
 *
 * Absent by design for everything else: no remote, no PR yet with a working
 * `gh`, or a `no_remote` repo. The notice only speaks once the probe has
 * answered, so it can't flash on every worktree switch. */
function GithubWarning({ wt }: { wt: Worktree }) {
  const cap = useStore((s) => githubFor(s.github, wt.project));
  const prKnown = useStore((s) => prRecordKnown(wt, s.prByWtId));
  const why = githubPrHint(cap, wt, prKnown);
  if (!why) return null;
  const headline = githubHeadline(why) ?? "GitHub features aren't available";
  return (
    <div className="flex items-center gap-1">
      <Tooltip label={headline}>
        <Button
          variant="ghost"
          icon
          aria-label={headline}
          onClick={() => useStore.setState({ activeTab: "pr" })}
        >
          <TriangleAlert size={16} className="text-warning" />
        </Button>
      </Tooltip>
      <Tooltip label="Install or sign in to the GitHub CLI">
        <Button
          variant="ghost"
          className="px-2 py-1 text-sub text-warning"
          onClick={openGithubSettings}
        >
          Configure
        </Button>
      </Tooltip>
    </div>
  );
}

function MainHeadActions({
  wt,
  id,
  running,
}: {
  wt: NonNullable<ReturnType<typeof currentWt>>;
  id: string;
  running: boolean;
}) {
  // Stopping the agent removes the Stop button, and the Start/Resume button
  // takes its place at the same spot — suppress it briefly so a click that
  // lands right after Stop can't instantly restart it. This used to clear
  // only on `onMouseLeave`, which left the button permanently invisible
  // whenever that event didn't fire (e.g. the pointer never actually left
  // the button's bounds after the click) — the only way out was switching
  // worktrees and back. A short timer clears it deterministically instead,
  // regardless of pointer movement; `onMouseLeave` still clears it early for
  // the common case of the pointer actually moving away.
  const wasRunningRef = useRef(running);
  const [suppressStart, setSuppressStart] = useState(false);
  // The ticket button opens the picker, whose source is derived — so name it
  // for what it will actually search.
  const source = useTicketSource();
  const ticketLabel =
    source.kind === "github"
      ? "Attach GitHub issue"
      : source.kind === "linear"
        ? "Attach Linear ticket"
        : "Attach ticket";
  useEffect(() => {
    if (wasRunningRef.current && !running) {
      setSuppressStart(true);
      const timer = setTimeout(() => setSuppressStart(false), 400);
      wasRunningRef.current = running;
      return () => clearTimeout(timer);
    }
    wasRunningRef.current = running;
  }, [running]);
  // `id` isn't read in the body — it's a reset trigger for switching worktrees.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset-on-key-change
  useEffect(() => setSuppressStart(false), [id]);
  const prByWtId = useStore((s) => s.prByWtId);
  const prInfo = resolvePr(wt, prByWtId).info;
  usePrChecksPolling(wt, prInfo?.state === "open");
  const starting = useStore((s) => s.startingIds.has(id));

  return (
    <header className={HEADER_CLASS} data-tauri-drag-region>
      <SidebarToggle />
      <div className="crumb flex items-baseline gap-1.5 min-w-0 overflow-hidden">
        <span className="crumb-project text-muted shrink-0">{wt.project}</span>
        <span className="crumb-sep text-muted shrink-0">/</span>
        <span className="crumb-feature min-w-0 font-semibold whitespace-nowrap overflow-hidden text-ellipsis">
          {worktreeTitle(wt)}
        </span>
      </div>
      {/* The PR's state at a glance (DEV-29): a worktree whose PR is draft or
        merged is otherwise indistinguishable from one with no PR at all
        without opening the PR tab. Shares `PrStatusBadge` with the PR pane so
        the two can't disagree. A PR the record doesn't name yet renders
        nothing — no "Checking…" chip next to every branch with a remote. */}
      {prInfo && <PrStatusBadge info={prInfo} />}
      <div className="head-actions ml-auto flex gap-1.5 items-center shrink-0">
        {running ? (
          <Tooltip label="Stop agent">
            <Button
              variant="ghost"
              icon
              aria-label="Stop agent"
              onClick={() => stopAgent(id)}
            >
              <Square size={16} />
            </Button>
          </Tooltip>
        ) : suppressStart ? (
          <Button
            disabled
            icon
            className="opacity-0"
            onMouseLeave={() => setSuppressStart(false)}
          >
            {wt.has_resumable_session ? (
              <StepForward size={16} />
            ) : (
              <Play size={16} />
            )}
          </Button>
        ) : starting ? (
          <Tooltip label="Starting…">
            <Button disabled icon aria-label="Starting">
              <Loader2 size={16} className="animate-spin" />
            </Button>
          </Tooltip>
        ) : (
          <>
            <Tooltip label={agentButtonLabel(wt)}>
              <Button
                icon
                aria-label={agentButtonLabel(wt)}
                onClick={() => startAgent(wt)}
              >
                {wt.has_resumable_session ? (
                  <StepForward size={16} />
                ) : (
                  <Play size={16} />
                )}
              </Button>
            </Tooltip>
            <Tooltip label="New session">
              <Button
                variant="ghost"
                icon
                aria-label="New session"
                onClick={() => startAgent(wt, true)}
              >
                <Plus size={16} />
              </Button>
            </Tooltip>
          </>
        )}
        <GithubWarning wt={wt} />
        <Tooltip label={ticketLabel}>
          <Button
            variant="ghost"
            icon
            aria-label={ticketLabel}
            onClick={() => useStore.setState({ linearDialogOpen: true })}
          >
            <Ticket size={16} />
          </Button>
        </Tooltip>
        <Tooltip label="Rename">
          <Button
            variant="ghost"
            icon
            aria-label="Rename worktree"
            onClick={() => openRenameDialog(wt)}
          >
            <Pencil size={16} />
          </Button>
        </Tooltip>
        <Tooltip label="Open in Zed">
          <Button
            variant="ghost"
            icon
            aria-label="Open in Zed"
            onClick={() => openZed(wt)}
          >
            <Code2 size={16} />
          </Button>
        </Tooltip>
        <Tooltip label="Open terminal">
          <Button
            variant="ghost"
            icon
            aria-label="Open terminal"
            onClick={() => openTerminal(wt)}
          >
            <Terminal size={16} />
          </Button>
        </Tooltip>
        <Tooltip label="Repaint terminal (Ctrl/Cmd+Shift+R)">
          <Button
            variant="ghost"
            icon
            aria-label="Repaint terminal"
            onClick={() => useStore.getState().sessionMgr?.repaintActive()}
          >
            <RotateCw size={16} />
          </Button>
        </Tooltip>
        <Tooltip label="Remove">
          <Button
            variant="ghost"
            icon
            aria-label="Remove worktree"
            onClick={() => openDeleteDialog(wt)}
          >
            <Trash2 size={16} />
          </Button>
        </Tooltip>
        <div className="ml-2">
          <ChangesToggle />
        </div>
      </div>
    </header>
  );
}
