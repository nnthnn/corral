import clsx from "clsx";
import {
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Ticket,
  TriangleAlert,
} from "lucide-react";
import { usePrChecksPolling } from "../hooks/usePrChecksPolling";
import {
  githubFor,
  githubHeadline,
  githubPrHint,
  openGithubSettings,
} from "../lib/github";
import {
  OPEN_WITH_GROUPS,
  openIn,
  openWithCurrent,
  openWithTargets,
} from "../lib/open-with";
import { prRecordKnown, resolvePr } from "../lib/pr";
import { toggleSetting } from "../lib/settings";
import { useTicketSource } from "../lib/tickets";
import { openRenameDialog } from "../lib/worktrees";
import { currentWt, useStore } from "../store";
import type { Worktree } from "../types";
import { worktreeTitle } from "../utils";
import { Button } from "./Button";
import styles from "./MainHead.module.css";
import { OpenWithMenu } from "./OpenWithMenu";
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

/** Shared wrapper class for both pane toggles: faint at rest, solid on
 * hover/focus or while its pane is collapsed (see MainHead.module.css). */
function toggleClass(collapsed: boolean): string {
  return clsx(styles.quiet, collapsed && styles.collapsed);
}

/** Lives permanently in the main column's header — unlike the changes-pane
 * toggle, the sidebar has no chrome of its own once collapsed, so this is
 * the only way to reopen it (and stays put rather than moving to wherever
 * the sidebar's edge happens to be). Faint until hovered or focused (see the
 * module's CSS), so it doesn't compete with the row's worktree actions. */
function SidebarToggle() {
  const sidebarCollapsed = useStore((s) => s.settings.sidebar_collapsed);
  return (
    <div className={toggleClass(sidebarCollapsed)}>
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
    </div>
  );
}

function ChangesToggle() {
  const changesCollapsed = useStore((s) => s.settings.changes_collapsed);
  return (
    <div className={toggleClass(changesCollapsed)}>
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
    </div>
  );
}

export function MainHead() {
  const wt = useStore(currentWt);

  if (!wt) {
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

  return <MainHeadActions wt={wt} />;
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

/** The header's "Open with" control: one split button for every app this
 * worktree can be handed to. The main half launches the editor (or terminal)
 * picked last; the caret lists them all (`OPEN_WITH_GROUPS`).
 *
 * Replaces a pair of fixed "Open in Zed" / "Open terminal" buttons — each
 * wired to a single Settings command — so trying another editor is a menu
 * pick rather than a trip to Settings. */
function OpenWith({ wt }: { wt: Worktree }) {
  // Subscribe to the four strings, not to `openWithTargets`'s result: that
  // returns a fresh object every call, and zustand would re-render forever.
  const editorKey = useStore((s) => s.settings.open_with_editor);
  const terminalKey = useStore((s) => s.settings.open_with_terminal);
  const editorCommand = useStore((s) => s.settings.editor_command);
  const terminalCommand = useStore((s) => s.settings.terminal_command);
  const lastKind = useStore((s) => s.settings.open_with_kind);
  const targets = openWithTargets({
    editor_command: editorCommand,
    terminal_command: terminalCommand,
    open_with_editor: editorKey,
    open_with_terminal: terminalKey,
  });
  // One button, two groups, so this stays one control in the header rather
  // than two split buttons. The main half follows the last pick: choosing a
  // terminal from the menu makes the button open that terminal.
  const current = openWithCurrent(targets, lastKind);
  if (!current) return null;
  return (
    <OpenWithMenu
      groups={OPEN_WITH_GROUPS}
      current={current.choice}
      currentKind={current.kind}
      onPick={(choice, kind) => openIn(wt, choice, kind)}
    />
  );
}

/** The selected worktree's identity and its worktree-level actions. The
 * agent's own controls (Start/Resume, New session, Stop, Repaint) live in the
 * Agent pane's toolbar (`AgentControls`), and removing a worktree in the
 * sidebar row's X, which shouldn't sit a stray click away from Stop.
 *
 * The title is the rename target (a pencil shows on hover), and the PR badge
 * opens the PR tab: the header names the worktree and its PR, and each name
 * is the way to act on it. */
function MainHeadActions({ wt }: { wt: Worktree }) {
  // The ticket button opens the picker, whose source is derived — so name it
  // for what it will actually search.
  const source = useTicketSource();
  const ticketLabel =
    source.kind === "github"
      ? "Attach GitHub issue"
      : source.kind === "linear"
        ? "Attach Linear ticket"
        : "Attach ticket";
  const prByWtId = useStore((s) => s.prByWtId);
  const prInfo = resolvePr(wt, prByWtId).info;
  usePrChecksPolling(wt, prInfo?.state === "open");

  return (
    <header className={HEADER_CLASS} data-tauri-drag-region>
      <SidebarToggle />
      <div className="crumb flex min-w-0 items-center gap-1.5 overflow-hidden">
        <span className="crumb-project text-muted shrink-0">{wt.project}</span>
        <span className="crumb-sep text-muted shrink-0">/</span>
        {/* No Tooltip: its wrapper span would stop the title truncating.
            The pencil that appears on hover says what a click does. */}
        <button
          type="button"
          aria-label={`Rename ${worktreeTitle(wt)}`}
          onClick={() => openRenameDialog(wt)}
          className={clsx(
            styles.rename,
            "flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md border-none bg-transparent px-1.5 py-0.5 text-left text-inherit [font:inherit] hover:bg-surface-2",
          )}
        >
          <span className="crumb-feature min-w-0 font-semibold whitespace-nowrap overflow-hidden text-ellipsis">
            {worktreeTitle(wt)}
          </span>
          <Pencil
            size={12}
            className={clsx(styles.pencil, "shrink-0 text-muted")}
          />
        </button>
      </div>
      {/* The PR's state at a glance (DEV-29): a worktree whose PR is draft or
        merged is otherwise indistinguishable from one with no PR at all
        without opening the PR tab. Shares `PrStatusBadge` with the PR pane so
        the two can't disagree. A PR the record doesn't name yet renders
        nothing — no "Checking…" chip next to every branch with a remote.
        It's also the way to the PR: clicking opens its tab, so the Changes
        pane no longer needs its own "PR #N" link. */}
      {prInfo && (
        <Tooltip label={`Open PR #${prInfo.number}`} placement="bottom">
          <button
            type="button"
            onClick={() => useStore.setState({ activeTab: "pr" })}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-none bg-transparent px-1.5 py-0.5 text-inherit [font:inherit] hover:bg-surface-2"
          >
            <span className="font-mono text-label text-muted">
              #{prInfo.number}
            </span>
            <PrStatusBadge info={prInfo} />
          </button>
        </Tooltip>
      )}
      <div className="head-actions ml-auto flex gap-1.5 items-center shrink-0">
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
        <OpenWith wt={wt} />
        <div className="ml-2">
          <ChangesToggle />
        </div>
      </div>
    </header>
  );
}
