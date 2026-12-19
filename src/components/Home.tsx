import clsx from "clsx";
import {
  Check,
  CircleX,
  FolderGit2,
  FolderPlus,
  Plus,
  TriangleAlert,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import buckBodyFront from "../assets/buck/buck-body-front.png";
import buckIcon from "../assets/buck/buck-icon.png";
import { selectWorktree } from "../lib/actions";
import {
  greeting,
  type HomeItem,
  type HomeState,
  homeSections,
  type NeedReason,
} from "../lib/home";
import { addProject, openNewProjectDialog } from "../lib/projects";
import { focusFirstProjectCreate } from "../lib/worktrees";
import { useStore } from "../store";
import { type RowPrMark, relativeTime, worktreeTitle } from "../utils";
import { Button } from "./Button";
import { AgentStateMark } from "./WorktreeRow";

/** What the main pane shows with no worktree selected: what needs you,
 * what's running, and what you were last on, each row opening its worktree.
 * With no worktrees yet it's the first-launch steps instead. */
export function Home() {
  // Exactly the slices `homeSections` reads, compared field by field, so a
  // change to any of them (and only them) re-renders the screen.
  const state: HomeState = useStore(
    useShallow((s) => ({
      worktrees: s.worktrees,
      sessions: s.sessions,
      prByWtId: s.prByWtId,
      checksByWtId: s.checksByWtId,
      justMergedIds: s.justMergedIds,
      selectedId: s.selectedId,
      acknowledgedWaiting: s.acknowledgedWaiting,
      seenCheckFailures: s.seenCheckFailures,
    })),
  );
  const projects = useStore((s) => s.projects);
  const { worktrees } = state;

  if (worktrees.length === 0)
    return <FirstLaunch hasProject={projects.length > 0} />;

  const { needs, running, recent } = homeSections(state);
  const counts = [
    running.length > 0 && `${running.length} running`,
    needs.length > 0 &&
      `${needs.length} need${needs.length === 1 ? "s" : ""} you`,
    `${worktrees.length} worktree${worktrees.length === 1 ? "" : "s"} in ${projects.length} project${projects.length === 1 ? "" : "s"}`,
  ].filter(Boolean);

  return (
    <div className="home absolute inset-0 overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-[760px] flex-col gap-4 px-9 py-7">
        <header className="flex items-center gap-3">
          <img src={buckIcon} alt="" className="size-8 object-contain" />
          <div className="min-w-0 flex-1">
            <h1 className="m-0 text-base font-semibold">{greeting()}</h1>
            <p className="m-0 text-sub text-muted">{counts.join(" · ")}</p>
          </div>
          <Button className="gap-1.5" onClick={() => void addProject()}>
            <FolderPlus size={14} />
            Add project
          </Button>
          <Button
            variant="primary"
            className="gap-1.5"
            onClick={() => focusFirstProjectCreate()}
          >
            <Plus size={14} />
            New worktree
          </Button>
        </header>

        {needs.length > 0 && (
          <Section title="Needs you" count={needs.length}>
            {needs.map((item) => (
              <NeedRow key={item.id} item={item} />
            ))}
          </Section>
        )}
        {running.length > 0 && (
          <Section title="Running" count={running.length}>
            {running.map((item) => (
              <ItemRow
                key={item.id}
                item={item}
                mark={
                  <AgentStateMark
                    mark={item.seenWaiting ? "waiting" : "working"}
                  />
                }
                // Waiting, but you've opened it since it asked: it's still
                // waiting, it just isn't news.
                state={item.seenWaiting ? "Waiting, seen" : "Working"}
                stateClass={item.seenWaiting ? "text-muted" : "text-success"}
                line={
                  item.summary ||
                  item.wt.status?.last_commit_message ||
                  "No commits yet"
                }
              />
            ))}
          </Section>
        )}
        {needs.length === 0 && running.length === 0 && (
          <p className="m-0 rounded-md border border-border bg-surface px-4 py-3 text-sub text-muted">
            Nothing needs you, and no agent is running. Pick a worktree, or
            start a new one.
          </p>
        )}
        {recent.length > 0 && (
          <section aria-label="Recent">
            <h2 className="mx-0.5 mt-1 mb-2 text-label font-semibold uppercase tracking-wide text-muted">
              Recent
            </h2>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2.5">
              {recent.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="flex min-w-0 cursor-pointer flex-col rounded-md border border-border bg-surface px-3 py-2.5 text-left hover:bg-surface-2"
                  onClick={() => selectWorktree(item.id)}
                >
                  <span className="truncate text-label text-muted">
                    {item.wt.project}
                  </span>
                  <span className="truncate text-body font-medium">
                    {worktreeTitle(item.wt)}
                  </span>
                  <span className="mt-1.5 truncate text-label text-muted">
                    {recentLine(item)}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="overflow-hidden rounded-md border border-border bg-surface"
    >
      <h2 className="m-0 flex px-3.5 py-2 text-label font-semibold uppercase tracking-wide text-muted">
        <span className="flex-1">{title}</span>
        <span className="font-mono font-normal">{count}</span>
      </h2>
      {children}
    </section>
  );
}

function ItemRow({
  item,
  mark,
  state,
  stateClass,
  line,
}: {
  item: HomeItem;
  mark: React.ReactNode;
  state: string;
  stateClass: string;
  line: string;
}) {
  return (
    <button
      type="button"
      className="flex w-full cursor-pointer items-center gap-3 border-t border-border px-3.5 py-2 text-left hover:bg-surface-2"
      onClick={() => selectWorktree(item.id)}
    >
      <span className="flex w-5.5 flex-none justify-center">{mark}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body">
          <span className="text-muted">{item.wt.project} / </span>
          <span className="font-medium">{worktreeTitle(item.wt)}</span>
          <span className={clsx("ml-2 text-sub", stateClass)}>{state}</span>
        </span>
        <span className="block truncate text-sub text-muted">{line}</span>
      </span>
      {item.lastActive > 0 && (
        <span className="flex-none text-label text-muted">
          {relativeTime(item.lastActive)}
        </span>
      )}
    </button>
  );
}

/** A reason's part of the row's second line. `lead` is whether it's the
 * row's first reason, which the label beside the name already states
 * ("Checks failed"), so its line needn't say it again. */
const REASON_TEXT: Record<
  NeedReason,
  (item: HomeItem, lead: boolean) => string
> = {
  waiting: () => "Waiting for you",
  // `exitLabel` already reads "Agent exited (1)": the label beside the name
  // says "Agent exited", so the line adds the code.
  exited: (item) => item.exitLabel ?? "exited",
  checks: (item, lead) => {
    const pr = `PR #${item.prMark?.number}`;
    const c = item.checks;
    const count = c ? `${c.failed} of ${c.total}` : null;
    if (lead) return count ? `${count} failed on ${pr}` : `On ${pr}`;
    return count ? `${count} checks failed on ${pr}` : `Checks failed on ${pr}`;
  },
  conflict: () => "Would conflict with its base branch",
  broken: () => "Its folder isn't a working git worktree",
};

const REASON_STATE: Record<NeedReason, { text: string; cls: string }> = {
  waiting: { text: "Waiting", cls: "text-warning" },
  exited: { text: "Agent exited", cls: "text-danger" },
  checks: { text: "Checks failed", cls: "text-danger" },
  conflict: { text: "Conflicts", cls: "text-danger" },
  broken: { text: "Broken", cls: "text-danger" },
};

function NeedRow({ item }: { item: HomeItem }) {
  const [first, ...rest] = item.reasons;
  const mark =
    first === "waiting" ? (
      <AgentStateMark mark="waiting" />
    ) : first === "exited" || first === "checks" ? (
      <CircleX size={14} className="text-danger" aria-hidden />
    ) : (
      <TriangleAlert size={14} className="text-danger" aria-hidden />
    );
  // A waiting agent's own last message says what it wants; the other
  // reasons follow it.
  const parts = [first, ...rest].map((r) =>
    r === "waiting" && item.summary
      ? `“${item.summary}”`
      : REASON_TEXT[r](item, r === first),
  );
  const line = parts.join(" · ");
  return (
    <ItemRow
      item={item}
      mark={mark}
      state={REASON_STATE[first].text}
      stateClass={REASON_STATE[first].cls}
      line={line}
    />
  );
}

const PR_WORD: Record<RowPrMark["tone"], string> = {
  merged: "merged",
  closed: "closed",
  failed: "checks failed",
  running: "checks running",
  draft: "draft",
  open: "open",
};

/** Recent's one line: the PR's state, else the branch's commits, then age. */
function recentLine(item: HomeItem): string {
  const commits = item.wt.status?.commits_ahead_of_base ?? 0;
  const what = item.prMark
    ? `PR #${item.prMark.number} ${PR_WORD[item.prMark.tone]}`
    : commits > 0
      ? `No PR · ${commits} commit${commits === 1 ? "" : "s"}`
      : "No changes yet";
  return item.lastActive > 0
    ? `${what} · ${relativeTime(item.lastActive)}`
    : what;
}

/** No worktrees yet: three steps, the current one active, earlier ones
 * ticked. Gone once the first worktree exists. */
function FirstLaunch({ hasProject }: { hasProject: boolean }) {
  return (
    <div className="home absolute inset-0 flex items-center justify-center overflow-y-auto bg-bg px-8">
      <div className="w-full max-w-[520px]">
        <div className="mb-4 flex items-center gap-4">
          <img src={buckBodyFront} alt="" className="size-24 object-contain" />
          <div>
            <h1 className="m-0 text-lg font-semibold">Welcome to Corral</h1>
            <p className="m-0 mt-1 text-sub text-muted">
              Run several coding agents at once, each in its own git worktree.
              Three steps to the first one.
            </p>
          </div>
        </div>
        <ol className="m-0 list-none overflow-hidden rounded-md border border-border bg-surface p-0">
          <Step
            n={1}
            title="Add a project"
            line="A git repository on this Mac. Corral makes worktrees from it; your checkout isn't touched."
            state={hasProject ? "done" : "active"}
          >
            <Button
              variant="primary"
              className="gap-1.5"
              onClick={() => void addProject()}
            >
              <FolderPlus size={14} />
              Add existing repo
            </Button>
            <Button className="gap-1.5" onClick={() => openNewProjectDialog()}>
              <FolderGit2 size={14} />
              Start a new one
            </Button>
          </Step>
          <Step
            n={2}
            title="Make a worktree"
            line="A branch in its own folder, with its own agent. Name it after the task."
            state={hasProject ? "active" : "todo"}
          >
            <Button
              variant="primary"
              className="gap-1.5"
              onClick={() => focusFirstProjectCreate()}
            >
              <Plus size={14} />
              New worktree
            </Button>
          </Step>
          <Step
            n={3}
            title="Give the agent a job"
            line="Type the task in the agent pane. Buck flags it in the sidebar when it needs you."
            state="todo"
          />
        </ol>
      </div>
    </div>
  );
}

function Step({
  n,
  title,
  line,
  state,
  children,
}: {
  n: number;
  title: string;
  line: string;
  state: "done" | "active" | "todo";
  children?: React.ReactNode;
}) {
  return (
    <li
      aria-current={state === "active" ? "step" : undefined}
      className={clsx(
        "flex gap-3.5 border-t border-border px-4 py-3.5 first:border-t-0",
        state === "todo" && "opacity-55",
      )}
    >
      <span
        className={clsx(
          "flex size-6 flex-none items-center justify-center rounded-full text-label font-semibold",
          state === "done" && "bg-success text-bg",
          state === "active" && "border border-primary text-text",
          state === "todo" && "border border-border text-muted",
        )}
      >
        {state === "done" ? <Check size={13} aria-label="Done" /> : n}
      </span>
      <div className="min-w-0 flex-1">
        <p className="m-0 text-body font-medium">{title}</p>
        <p className="m-0 mt-0.5 text-sub text-muted">{line}</p>
        {state === "active" && children && (
          <div className="mt-2.5 flex flex-wrap gap-2">{children}</div>
        )}
      </div>
    </li>
  );
}
