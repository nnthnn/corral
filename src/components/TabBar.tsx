import clsx from "clsx";
import { GitPullRequest, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { closeTab } from "../lib/actions";
import { checksArePending } from "../lib/checks";
import { githubFor, githubHeadline, githubPrHint } from "../lib/github";
import { prRecordKnown, resolvePr } from "../lib/pr";
import {
  currentWt,
  sessionStatus,
  type TabId,
  useStore,
  worktreeTabIds,
} from "../store";
import type { GithubCapability } from "../types";
import { wtId } from "../utils";
import { BullSpinner } from "./BullSpinner";
import { LassoSpinner } from "./LassoSpinner";
import { WagonWheelSpinner } from "./spinners";
import { Tooltip } from "./Tooltip";

const NAV_CLASS =
  "tab-bar flex gap-1 pt-1.5 px-3 border-b border-border bg-surface";

const TAB_LABEL: Record<Exclude<TabId, "pr">, string> = {
  agent: "Agent",
  run: "Run",
  setup: "Setup",
  file: "File",
};

export function TabBar() {
  const wt = useStore(currentWt);
  const tabIds = useStore(useShallow((s) => worktreeTabIds(s)));
  const activeTab = useStore((s) => s.activeTab);
  const fileTab = useStore((s) => s.fileTab);
  const working = useStore(
    (s) => !!wt && sessionStatus(s, wtId(wt))?.cls === "working",
  );
  const prByWtId = useStore((s) => s.prByWtId);
  const prInfo = wt ? resolvePr(wt, prByWtId).info : null;
  // Why there's no PR tab, when GitHub is the reason (missing/signed-out
  // `gh`, or a repo with no GitHub remote). The PR tab used to just never
  // appear in that case — indistinguishable from "no PR opened yet" (DEV-69).
  //
  // One notice at the end of the strip explains *why* GitHub work is
  // unavailable, and clicking it opens the PR pane's fuller version — a pane
  // that can't otherwise be reached without a PR. The rule is the shared
  // `githubPrHint`, derived here from the same three inputs `PrPane` asks
  // `useGithubPrHint` for, so the notice and the pane can't disagree.
  const githubCap = useStore((s) =>
    wt ? githubFor(s.github, wt.project) : null,
  );
  const prKnown = useStore((s) => (wt ? prRecordKnown(wt, s.prByWtId) : false));
  const githubWhy = wt ? githubPrHint(githubCap, wt, prKnown) : null;
  const prChecksPending = useStore((s) =>
    wt ? checksArePending(s.checksByWtId.get(wtId(wt))) : false,
  );
  const runRunning = useStore(
    (s) => !!wt && s.run.get(wtId(wt))?.running === true,
  );
  const setupRunning = useStore(
    (s) => !!wt && s.provisioning.get(wtId(wt))?.running === true,
  );

  // The PR tab is offered only for a known PR (`worktreeTabIds`); the notice
  // is the one thing to add even when nothing else is showing.
  //
  // With a worktree selected, the bar always renders, even when the only tab
  // is Agent: a bar that came and went with the PR tab would shift every
  // pane below it. It holds tabs only; each pane keeps its own controls (the
  // agent's are in `AgentPane`'s toolbar). With none selected there's nothing
  // to show: the notice below needs a worktree to describe, so it can't stand
  // in for the tabs.
  if (!wt) return null;

  return (
    <nav className={clsx(NAV_CLASS, "items-center")}>
      {tabIds.map((id) => {
        const closable = id === "file";
        return (
          // biome-ignore lint/a11y/useSemanticElements: nests the real close <button> below, invalid inside a <button>
          <div
            key={id}
            className={clsx("tab", id === activeTab && "active")}
            role="button"
            tabIndex={0}
            onClick={() => useStore.setState({ activeTab: id })}
            onKeyDown={(e) => {
              // Ignore keys bubbled from the nested close button — otherwise
              // our preventDefault() cancels its Enter/Space activation.
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                useStore.setState({ activeTab: id });
              }
            }}
          >
            <span
              className="tab-label inline-flex items-center gap-1.5"
              title={id === "file" ? fileTab?.path : undefined}
            >
              {id === "agent" && working && <BullSpinner />}
              {id === "run" && runRunning && (
                <WagonWheelSpinner className="size-3.5" />
              )}
              {id === "setup" && setupRunning && (
                <LassoSpinner className="size-3.5" />
              )}
              {id === "pr" && prChecksPending && (
                <LassoSpinner className="size-3.5" />
              )}
              {/* The File tab names the open file: it's the only file tab,
               * and its body is a diff or a preview depending on the file. */}
              {id === "pr"
                ? `PR #${prInfo?.number}`
                : id === "file" && fileTab
                  ? fileTab.path.split("/").pop()
                  : TAB_LABEL[id]}
            </span>
            {closable && (
              <Tooltip label="Close tab">
                <button
                  type="button"
                  className="tab-close bg-transparent border-none cursor-pointer opacity-60 rounded-sm px-1 flex items-center hover:opacity-100 hover:bg-surface-2/80 ml-2 -mr-3"
                  aria-label="Close tab"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(id);
                  }}
                >
                  <X size={13} />
                </button>
              </Tooltip>
            )}
          </div>
        );
      })}
      {githubWhy && !prInfo && <GithubNotice why={githubWhy} />}
    </nav>
  );
}

/** The one-line "why there's no PR tab" notice, rendered at the end of the
 * strip when GitHub is the reason (missing/signed-out `gh`, or a repo with no
 * GitHub remote). The PR tab used to just never appear in that case —
 * indistinguishable from "no PR opened yet" (DEV-69).
 *
 * One notice explains *why* GitHub work is unavailable, and clicking it opens
 * the PR pane's fuller version — a pane that can't otherwise be reached
 * without a PR. The rule is the shared `githubPrHint`, derived by `TabBar`
 * from the same three inputs `PrPane` asks `useGithubPrHint` for, so the
 * notice and the pane can't disagree. */
function GithubNotice({ why }: { why: GithubCapability }) {
  return (
    <Tooltip label="GitHub features aren't available — open the explanation">
      <button
        type="button"
        onClick={() => useStore.setState({ activeTab: "pr" })}
        className="ml-auto inline-flex min-w-0 cursor-pointer items-center gap-1.5 border-none bg-transparent pl-3 text-left text-sub text-warning [font:inherit] hover:text-text"
      >
        <GitPullRequest size={13} className="shrink-0" />
        <span className="truncate">{githubHeadline(why)}</span>
      </button>
    </Tooltip>
  );
}
