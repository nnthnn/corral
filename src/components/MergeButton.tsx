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
import { ChevronDown, Loader2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  checksAreBlocking,
  checksBlockedNote,
  fetchMergeMethods,
  mergeMethodsOrAll,
  mergePr,
} from "../lib/checks";
import { prRecordKnown, resolvePr, settledPrInfo } from "../lib/pr";
import { setSettings } from "../lib/settings";
import {
  askAgentToPreparePullRequest,
  mergeWorktree,
  openDeleteDialog,
} from "../lib/worktrees";
import { useStore } from "../store";
import type { CheckRun, MergeMethodName, PrInfo, Worktree } from "../types";
import { isFullyMerged, isMergeComplete, wtId } from "../utils";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

/** The merge methods the "Merge PR" split button offers, in the order the
 * menu lists them. */
const MERGE_METHODS: { name: MergeMethodName; label: string }[] = [
  { name: "merge", label: "Merge commit" },
  { name: "squash", label: "Squash" },
  { name: "rebase", label: "Rebase" },
];

const ALL_MERGE_METHODS: MergeMethodName[] = MERGE_METHODS.map((m) => m.name);

/** The method the button's main half uses: the remembered pick
 * (`Settings.pr_merge_method`) when the repo allows it, else the first allowed
 * method in `MERGE_METHODS` order. When the repo allows none, the remembered
 * pick (or "merge" when unset) is still used — GitHub rejects it — rather
 * than offering a method the UI knows is forbidden. The stored setting is
 * never rewritten. */
export function mergeMethodFromSetting(
  setting: string | undefined,
  allowed: MergeMethodName[] = ALL_MERGE_METHODS,
): MergeMethodName {
  const remembered = MERGE_METHODS.some((m) => m.name === setting)
    ? (setting as MergeMethodName)
    : "merge";
  if (allowed.length === 0) return remembered;
  if (allowed.includes(remembered)) return remembered;
  return (
    MERGE_METHODS.find((m) => allowed.includes(m.name))?.name ?? remembered
  );
}

/** "Merge PR" split button: the main half merges with the remembered method,
 * the caret opens a menu to pick another one. Picking a method remembers it
 * (so the next merge uses it) and merges with it right away — a pick is a
 * merge, not just a preference toggle. The menu offers only the methods the
 * PR's base repo allows (one cached lookup per worktree, shared with the hover
 * card); when the repo allows just one method (or none), this renders a plain
 * "Merge PR" button with no caret or menu. Mirrors
 * `OpenWithMenu`'s floating-menu plumbing and `CopyPathMenu`'s split-button
 * shape. */
function MergePrButton({ wt }: { wt: Worktree }) {
  const setting = useStore((s) => s.settings.pr_merge_method);
  const id = wtId(wt);
  // The allowed set is cached per worktree (`mergeMethodsByWtId`) and shared
  // by every surface showing this worktree's Merge button (Changes pane,
  // hover card). An absent entry means "unknown": the caret is held back
  // until the lookup answers, so the user can't pick a method the repo
  // forbids before the filtered menu lands (the main half stays usable with
  // the remembered method). A failed lookup also leaves it absent, and an
  // unknown set falls back to all three — GitHub rejects a forbidden method.
  const cached = useStore((s) => s.mergeMethodsByWtId.get(id));
  // Hold the caret until the lookup settles either way (success = filtered
  // menu, failure = all three) so a fast click can't pick a method before the
  // filtered set arrives; a failed lookup still unblocks the menu.
  const [settled, setSettled] = useState(cached !== undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: fetch on worktree change only
  useEffect(() => {
    let cancelled = false;
    setSettled(!!useStore.getState().mergeMethodsByWtId.has(id));
    void fetchMergeMethods(wt).then(() => {
      if (!cancelled) setSettled(true);
    });
    return () => {
      cancelled = true;
    };
  }, [id]);
  const allowed = mergeMethodsOrAll(cached);
  const menuReady = settled || cached !== undefined;
  const current = mergeMethodFromSetting(setting, allowed);
  const menuMethods = MERGE_METHODS.filter((m) => allowed.includes(m.name));
  // One allowed method (or none: GitHub will reject the remembered pick, so
  // there's nothing to choose) renders a plain button with no menu.
  const onlyMethod =
    menuMethods.length === 1
      ? menuMethods[0].name
      : menuMethods.length === 0
        ? current
        : null;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  // The caret is the menu's reference element. `useDismiss`'s outside-press
  // listener would otherwise close the menu on the caret's own pointerdown,
  // and the button's onClick then sees `open` already false and re-opens it —
  // so clicking the caret could never close the menu.
  const caretRef = useRef<HTMLButtonElement>(null);

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: "bottom-end",
    middleware: [offset(4), flip({ padding: 8 }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });
  const dismiss = useDismiss(context, {
    outsidePress: (event) =>
      !(event.target instanceof Node) ||
      !caretRef.current?.contains(event.target),
  });
  const role = useRole(context, { role: "menu" });
  const { getFloatingProps } = useInteractions([dismiss, role]);

  // Highlight the current method, so opening the menu and pressing Enter does
  // what clicking the main half does.
  // biome-ignore lint/correctness/useExhaustiveDependencies: initial highlight only
  useEffect(() => {
    if (!open) return;
    const index = menuMethods.findIndex((m) => m.name === current);
    setActive(index >= 0 ? index : 0);
    const id = requestAnimationFrame(() => menuRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  function choose(method: MergeMethodName): void {
    setSettings({ pr_merge_method: method });
    void mergePr(wt, method);
    setOpen(false);
  }

  if (onlyMethod) {
    return (
      <Button variant="primary" onClick={() => mergePr(wt, onlyMethod)}>
        Merge PR
      </Button>
    );
  }

  // A repo with one method renders the plain button above; the caret/menu
  // only exists for the multi-method case (or while the allowed set is
  // still unknown).

  return (
    <>
      <span
        className={clsx(
          "inline-flex items-stretch overflow-hidden rounded-md",
          open && "bg-surface-2",
        )}
      >
        <Button
          variant="primary"
          className="rounded-r-none"
          onClick={() => mergePr(wt, current)}
        >
          Merge PR
        </Button>
        <Tooltip label="Choose merge method">
          <Button
            ref={(node) => {
              refs.setReference(node);
              caretRef.current = node;
            }}
            variant="primary"
            className="rounded-l-none border-l border-bg/40 px-1.5"
            aria-label="Choose merge method"
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={!menuReady}
            onClick={() => setOpen((v) => !v)}
          >
            <ChevronDown size={12} />
          </Button>
        </Tooltip>
      </span>
      {open && (
        <FloatingPortal>
          <div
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
                  setActive((i) => (i + 1) % menuMethods.length);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive(
                    (i) => (i - 1 + menuMethods.length) % menuMethods.length,
                  );
                } else if (e.key === "Home") {
                  e.preventDefault();
                  setActive(0);
                } else if (e.key === "End") {
                  e.preventDefault();
                  setActive(menuMethods.length - 1);
                } else if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  const method = menuMethods[active];
                  if (method) choose(method.name);
                }
              },
            })}
            style={floatingStyles}
            tabIndex={-1}
            aria-activedescendant={`merge-method-${menuMethods[active]?.name}`}
            className="z-[100] min-w-40 rounded-md border border-border bg-surface-2 p-1 shadow-[0_4px_16px_rgba(0,0,0,0.45)]"
          >
            {menuMethods.map((method, index) => (
              <button
                key={method.name}
                type="button"
                role="menuitem"
                tabIndex={-1}
                id={`merge-method-${method.name}`}
                aria-current={method.name === current ? "true" : undefined}
                onMouseEnter={() => setActive(index)}
                onClick={() => choose(method.name)}
                className={clsx(
                  "flex w-full items-center justify-between gap-3 rounded-sm px-2 py-1 text-left text-label",
                  index === active ? "bg-text/10 text-text" : "text-muted",
                )}
              >
                <span className="whitespace-nowrap">{method.label}</span>
                {method.name === current && (
                  <span className="font-mono text-[10px] text-muted/70">
                    current
                  </span>
                )}
              </button>
            ))}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}

export type MergeButtonState =
  | { kind: "hidden" }
  | { kind: "note"; text: string }
  | { kind: "merge" }
  | { kind: "remove" }
  | { kind: "open_pr" }
  | { kind: "push_updates" }
  | { kind: "merge_pr"; blocked: boolean; blockedByReview: boolean };

/** The pieces `ChangesPane` needs to lay the header out as
 * PR controls | status text | action buttons. `note` is the muted reason
 * (dirty tree, waiting checks, …), and `action` is the primary button/loader
 * (or `null` when the state has no action, e.g. blocked checks). */
export type MergeButtonContent = {
  state: MergeButtonState;
  note: string | null;
  action: ReactNode;
};

/** When there's nothing to merge or push, the button is hidden — but if the
 * worktree still has work in flight (uncommitted edits, unresolved
 * conflicts), surface a muted note instead of silence so the empty header
 * slot doesn't look broken or hide why there's no action available.
 *
 * Uncommitted changes take precedence over conflicts: either way the tree
 * must be clean before merging or rebasing, and this matches `RebaseButton`,
 * which shows alongside this one. */
function noteOrHidden(st: NonNullable<Worktree["status"]>): MergeButtonState {
  if (st.staged + st.modified + st.untracked > 0)
    return { kind: "note", text: "Uncommitted changes" };
  if (st.conflicts > 0) return { kind: "note", text: "Resolve conflicts" };
  return { kind: "hidden" };
}

/** Picks the one action the worktree header offers. Two PR inputs, on purpose:
 *
 * - `prInfo` (`resolvePr`) is what the *acting* arms may use — "Merge PR",
 *   "Push updates", "Open PR". A poll-reported PR is not evidence for those
 *   (it can be minutes old, and a poll-reported open PR can hide a merge), so
 *   they also wait on `known` (`prRecordKnown`).
 * - `settledInfo` (`settledPrInfo`) is what the *finished* arms use — only the
 *   "Remove" decision. It additionally honours a poll-reported merge, which is
 *   the one stale answer that costs nothing: `git branch -d` refuses an
 *   unmerged branch.
 *
 * `known` (`prRecordKnown`) is whether this app-run has a live answer for the
 * worktree's PR at all, not a PR's contents. Keep the inputs sharp: the acting
 * arms must not read `settledInfo`'s poll fallback, and the remove arm must not
 * be gated on `known` — each is deliberately blind to the other. */
function mergeButtonState(
  wt: Worktree,
  justMerged: boolean,
  prInfo: PrInfo | null,
  settledInfo: PrInfo | null,
  known: boolean,
  checks: CheckRun[] | undefined,
): MergeButtonState {
  const st = wt.status;
  if (!st) return { kind: "hidden" };
  const dirty = st.staged + st.modified + st.untracked;

  if (st.has_remote) {
    // Shared with `RebaseButton`: a merged PR means "Remove", even while the
    // local branch still looks ahead/conflicted after a squash merge.
    // Deliberately before the `known` gate below, and read off `settledInfo`:
    // removal is the one decision a poll-reported merge may settle, since
    // `git branch -d` refuses an unmerged branch, so a stale "merged" costs
    // nothing but a refusal — while leaving a finished worktree with no
    // action at all costs the user a dead end (`prRecordKnown` is often never
    // true for a local-only worktree or a `gh` that keeps failing).
    if (isMergeComplete(st, settledInfo, justMerged)) return { kind: "remove" };
    const prOpen = prInfo?.state === "open";
    if (!prOpen && st.commits_ahead_of_base === 0 && dirty === 0)
      return noteOrHidden(st);
    // No live answer for this worktree's PR this app-run: `prInfo` comes from
    // the coarse poll at best, so "open" and "no PR" are both unconfirmed.
    // Offering "Open PR" here asks the agent to create a second PR when one
    // may already exist; the selected worktree's own `syncPr` is on its way,
    // so hold the action until it answers (DEV-81).
    if (!known) return { kind: "note", text: "Checking PR…" };
    if (prOpen) {
      if (st.ahead > 0 || dirty > 0) {
        return { kind: "push_updates" };
      }
      // GitHub gates a merge on an outstanding required review just as hard as
      // on a red check: `gh pr merge` would refuse, and its refusal ("not
      // mergeable: reviews not approved") reads as corral being broken rather
      // than GitHub's rule. So hide the action and say why, the way a failing
      // check does (DEV-72). `review_decision` lives on the *status*
      // (`PrInfo`), so a status-only sync still carries the fresh verdict —
      // see `PrPane`'s note on DEV-84. Only `REVIEW_REQUIRED` blocks; an empty
      // decision means the repo requires no review, and `APPROVED` is GitHub
      // saying there is nothing left to wait for.
      const blockedByReview = prInfo.review_decision === "REVIEW_REQUIRED";
      return {
        kind: "merge_pr",
        blocked: blockedByReview || checksAreBlocking(checks),
        blockedByReview,
      };
    }
    return { kind: "open_pr" };
  }

  if (isFullyMerged(st, prInfo, justMerged)) return { kind: "remove" };
  if (st.commits_ahead_of_base === 0) return noteOrHidden(st);
  if (dirty > 0 || st.conflicts > 0) return noteOrHidden(st);
  return { kind: "merge" };
}

/** Shared state + rendered pieces for `MergeButton` and the Changes pane
 * header. Kept as a hook so `ChangesPane` can place the note and action in
 * separate layout slots without duplicating the merge-state logic. */
export function useMergeButtonContent(
  wt: Worktree | null,
  allowAgentActions = true,
): MergeButtonContent {
  const id = wt ? wtId(wt) : null;
  const justMerged = useStore((s) => (id ? s.justMergedIds.has(id) : false));
  const merging = useStore((s) => (id ? s.mergingIds.has(id) : false));
  const mergingPr = useStore((s) => (id ? s.mergingPrIds.has(id) : false));
  const preparingPr = useStore((s) => (id ? s.preparingPr.has(id) : false));
  const prByWtId = useStore((s) => s.prByWtId);
  // The status a *pure* decision would see, and the one the "finished" arms
  // get: the latter also honours a poll-reported merge when there's no live
  // record (`settledPrInfo`), so a squash-merged worktree stays removable even
  // when `gh` never answers — see `mergeButtonState`'s call.
  const livePrInfo = wt ? resolvePr(wt, prByWtId).info : null;
  const settledInfo = wt ? settledPrInfo(wt, prByWtId) : null;
  // Whether `prInfo` is a live answer at all, or a guess from the coarse poll
  // — see `prRecordKnown`.
  const known = wt ? prRecordKnown(wt, prByWtId) : false;
  const checks = useStore((s) => (id ? s.checksByWtId.get(id) : undefined));

  if (!wt) return { state: { kind: "hidden" }, note: null, action: null };

  const state = mergeButtonState(
    wt,
    justMerged,
    livePrInfo,
    settledInfo,
    known,
    checks,
  );
  const note =
    state.kind === "note"
      ? state.text
      : state.kind === "merge_pr" && state.blocked
        ? state.blockedByReview
          ? "Approval required"
          : checksBlockedNote(checks)
        : null;

  let action: ReactNode = null;
  if (state.kind === "remove") {
    action = (
      <Button variant="primary" onClick={() => openDeleteDialog(wt)}>
        Remove
      </Button>
    );
  } else if (state.kind === "open_pr" && allowAgentActions) {
    action = (
      <Button
        variant="primary"
        disabled={preparingPr}
        onClick={() => askAgentToPreparePullRequest(wt, "create")}
      >
        {preparingPr ? "Preparing PR…" : "Open PR"}
      </Button>
    );
  } else if (state.kind === "push_updates" && allowAgentActions) {
    action = (
      <Button
        variant="primary"
        disabled={preparingPr}
        onClick={() => askAgentToPreparePullRequest(wt, "update")}
      >
        {preparingPr ? "Preparing PR…" : "Push updates"}
      </Button>
    );
  } else if (state.kind === "merge_pr") {
    if (mergingPr) {
      action = (
        // `min-w-28` gives the loading state a floor instead of letting it
        // be sized purely by its (short) label. Without it, the Changes
        // column's crowded header — PR chip, note, Rebase, Review, this
        // button — can squeeze it until webkit ellipsises the text *without*
        // an ellipsis, which read as "Merging…" losing its tail. While a
        // merge is in flight this is the only control that matters, so it
        // keeps its width and takes the space from the note instead.
        <Button
          variant="primary"
          disabled
          className="inline-flex items-center justify-center gap-1.5 min-w-28"
        >
          <Loader2 size={14} className="animate-spin" />
          Merging…
        </Button>
      );
    } else if (!state.blocked) {
      action = <MergePrButton wt={wt} />;
    }
  } else if (state.kind === "merge") {
    action = merging ? (
      // Same loading-state width as the PR arm above (see the comment there).
      <Button
        variant="primary"
        disabled
        className="inline-flex items-center justify-center gap-1.5 min-w-28"
      >
        <Loader2 size={14} className="animate-spin" />
        Merging…
      </Button>
    ) : (
      <Button variant="primary" onClick={() => mergeWorktree(wt)}>
        Merge to main
      </Button>
    );
  }

  return { state, note, action };
}

/** The worktree's primary git-workflow action (merge / open PR / push
 * updates / remove), derived from its status + PR state. Shared by
 * `ChangesPane` (the right-hand branch-diff pane) and `WorktreeHoverCard`
 * (the sidebar's compact hover panel) so the two surfaces never disagree
 * about what action is available.
 *
 * Renders no "View PR" link of its own: that lives with the PR-number
 * indicator instead, passed in as `children` (see below).
 *
 * `children` render *between* the status note and the action button — so the
 * Changes pane header can slot its PR controls in there, leaving the note
 * ("Waiting on checks…", "Uncommitted changes", …) reading to their left and
 * the action button on the far right. The Changes pane uses
 * `useMergeButtonContent` directly when it needs those pieces in separate
 * layout slots; this component is the compact `note + children + action`
 * composition used elsewhere (and by the hover card).
 */
export function MergeButton({
  wt,
  allowAgentActions = true,
  children,
}: {
  wt: Worktree;
  allowAgentActions?: boolean;
  children?: ReactNode;
}) {
  const { state, note, action } = useMergeButtonContent(wt, allowAgentActions);
  if (state.kind === "hidden") return children ?? null;
  return (
    <>
      {note && (
        <span className="text-muted text-label whitespace-nowrap" title={note}>
          {note}
        </span>
      )}
      {children}
      {action}
    </>
  );
}
