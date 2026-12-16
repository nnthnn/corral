import {
  type AppState,
  sessionStatus,
  useStore,
  wantsAttention,
} from "../store";
import type { ChecksSummary, Worktree } from "../types";
import { type RowPrMark, summarizeText, worktreeMarks, wtId } from "../utils";
import { summarizeChecks } from "./checks";
import { resolvePr } from "./pr";

/** Why a worktree is in Needs you. Listed in the order the home screen ranks
 * them, which is deliberate: what's blocking work you could unblock now
 * first, then what's broken, then what can wait for you to get to it.
 *
 * - `waiting`: an agent is stopped on a question for you.
 * - `exited`: an agent crashed, so nothing is moving there.
 * - `broken`: the folder isn't a working git worktree; needs a hand fix.
 * - `conflict`: the branch would conflict with its base.
 * - `checks`: the PR's checks failed, and you haven't opened it since. */
export const NEED_ORDER = [
  "waiting",
  "exited",
  "broken",
  "conflict",
  "checks",
] as const;
export type NeedReason = (typeof NEED_ORDER)[number];

export interface HomeItem {
  wt: Worktree;
  id: string;
  /** Needs you only: every reason that applies, in `NEED_ORDER`. */
  reasons: NeedReason[];
  /** Running only: the agent is waiting, but you've already seen it. */
  seenWaiting: boolean;
  prMark: RowPrMark | null;
  /** The PR's checks, for "2 of 5 checks failed". */
  checks: ChecksSummary | null;
  /** `worktreeMarks`' exit label ("Agent exited (1)"). */
  exitLabel?: string;
  /** Last commit time (unix seconds), for order and age. */
  lastActive: number;
  /** The agent's last message, flattened to one line (`summarizeText`). */
  summary: string | null;
}

export interface HomeSections {
  needs: HomeItem[];
  /** Agents running that don't need you: working, or waiting but seen. */
  running: HomeItem[];
  recent: HomeItem[];
}

/** How many worktrees Recent shows. */
export const RECENT_LIMIT = 6;

/** The state the home screen reads. Narrow, so its subscription
 * (`useShallow` over these slices) says exactly what re-renders it. */
export type HomeState = Pick<
  AppState,
  | "worktrees"
  | "sessions"
  | "prByWtId"
  | "checksByWtId"
  | "justMergedIds"
  | "selectedId"
  | "acknowledgedWaiting"
  | "seenCheckFailures"
>;

function checksFor(s: HomeState, wt: Worktree): ChecksSummary | null {
  const live = s.checksByWtId.get(wtId(wt));
  return live ? summarizeChecks(live) : (wt.pr_checks ?? null);
}

/** Identifies one round of failed checks on a worktree's PR: its number, head
 * commit and failure count. A push (new head) or another failing run makes a
 * new key, so the failure counts as unseen again. `null` when nothing is
 * failing. */
export function checkFailureKey(s: HomeState, wt: Worktree): string | null {
  const prInfo = resolvePr(wt, s.prByWtId).info;
  const checks = checksFor(s, wt);
  if (!prInfo || !checks || checks.failed === 0) return null;
  return `${prInfo.number}:${prInfo.version ?? ""}:${checks.failed}`;
}

/** Note that the user has seen `id`'s failed checks (they opened it), so the
 * home screen stops listing them under Needs you until they change. Called
 * on selection, for the worktree being left and the one being opened. */
export function markChecksSeen(id: string): void {
  const s = useStore.getState();
  const wt = s.worktrees.find((w) => wtId(w) === id);
  const key = wt ? checkFailureKey(s, wt) : null;
  if (!key || s.seenCheckFailures.get(id) === key) return;
  const seenCheckFailures = new Map(s.seenCheckFailures);
  seenCheckFailures.set(id, key);
  useStore.setState({ seenCheckFailures });
}

/** Sort the home screen's worktrees into what needs you, what's running, and
 * the rest by recency. Uses the sidebar row's own marks (`worktreeMarks`)
 * and attention rule (`wantsAttention`), so the two agree. A worktree lands
 * in one section only. */
export function homeSections(s: HomeState): HomeSections {
  const needs: HomeItem[] = [];
  const running: HomeItem[] = [];
  const rest: HomeItem[] = [];
  for (const wt of s.worktrees) {
    const id = wtId(wt);
    const session = sessionStatus(s as AppState, id);
    const checks = checksFor(s, wt);
    const marks = worktreeMarks({
      wt,
      prInfo: resolvePr(wt, s.prByWtId).info,
      checks,
      justMerged: s.justMergedIds.has(id),
      session,
    });
    const has: Record<NeedReason, boolean> = {
      waiting: wantsAttention(s as AppState, id),
      exited: marks.agent === "exited",
      broken: marks.broken,
      conflict: marks.conflict,
      checks:
        marks.prMark?.tone === "failed" &&
        s.seenCheckFailures.get(id) !== checkFailureKey(s, wt),
    };
    const raw = s.sessions.get(id)?.last_summary;
    const item: HomeItem = {
      wt,
      id,
      reasons: NEED_ORDER.filter((r) => has[r]),
      seenWaiting: marks.agent === "waiting" && !has.waiting,
      prMark: marks.prMark,
      checks,
      lastActive: wt.status?.last_commit_time ?? 0,
      summary: raw ? summarizeText(raw) : null,
    };
    if (marks.exitLabel) item.exitLabel = marks.exitLabel;
    if (item.reasons.length > 0) needs.push(item);
    else if (marks.agent === "working" || marks.agent === "waiting")
      running.push(item);
    else rest.push(item);
  }
  const byRecent = (a: HomeItem, b: HomeItem) => b.lastActive - a.lastActive;
  // Needs you: most urgent reason first, then newest.
  const rank = (i: HomeItem) => NEED_ORDER.indexOf(i.reasons[0]);
  needs.sort((a, b) => rank(a) - rank(b) || byRecent(a, b));
  running.sort(byRecent);
  rest.sort(byRecent);
  return { needs, running, recent: rest.slice(0, RECENT_LIMIT) };
}

/** "Good morning" and so on, by the local hour. */
export function greeting(date = new Date()): string {
  const h = date.getHours();
  if (h < 5) return "Working late";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}
