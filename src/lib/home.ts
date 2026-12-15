import { type AppState, sessionStatus } from "../store";
import type { ChecksSummary, Worktree } from "../types";
import {
  agentMark,
  isMergeComplete,
  type RowPrMark,
  rowPrMark,
  summarizeText,
  wtId,
} from "../utils";
import { summarizeChecks } from "./checks";
import { resolvePr } from "./pr";

/** Why a worktree is in Needs you, most urgent first. */
export type NeedReason =
  | "waiting"
  | "exited"
  | "checks"
  | "conflict"
  | "broken";

export interface HomeItem {
  wt: Worktree;
  id: string;
  /** Needs you only: every reason that applies, most urgent first. */
  reasons: NeedReason[];
  prMark: RowPrMark | null;
  /** `sessionStatus`'s label for an error exit ("exited (1)"). */
  exitLabel?: string;
  /** Last commit time (unix seconds), for Recent's order and age. */
  lastActive: number;
  /** The agent's last message, flattened to one line (`summarizeText`). */
  summary: string | null;
}

export interface HomeSections {
  needs: HomeItem[];
  working: HomeItem[];
  recent: HomeItem[];
}

/** How many worktrees Recent shows. */
export const RECENT_LIMIT = 6;

/** Sort the home screen's worktrees into what needs you, what's working, and
 * the rest by recency. Reads the same marks as the sidebar row
 * (`useWorktreeMarks`): agent state, PR and checks, conflict with base, a
 * broken status. A worktree lands in one section only: a working agent whose
 * PR checks failed is in Needs you. */
export function homeSections(s: AppState): HomeSections {
  const needs: HomeItem[] = [];
  const working: HomeItem[] = [];
  const rest: HomeItem[] = [];
  for (const wt of s.worktrees) {
    const id = wtId(wt);
    const prInfo = resolvePr(wt, s.prByWtId).info;
    const mergeComplete = isMergeComplete(
      wt.status,
      prInfo,
      s.justMergedIds.has(id),
    );
    const live = s.checksByWtId.get(id);
    const checks: ChecksSummary | null = live
      ? summarizeChecks(live)
      : (wt.pr_checks ?? null);
    const prMark = rowPrMark(prInfo, checks, mergeComplete);
    const status = sessionStatus(s, id);
    const agent = agentMark(status, wt.has_resumable_session);
    const reasons: NeedReason[] = [];
    if (agent === "waiting") reasons.push("waiting");
    if (agent === "exited") reasons.push("exited");
    if (prMark?.tone === "failed") reasons.push("checks");
    if (!mergeComplete && wt.status?.conflicts_with_base)
      reasons.push("conflict");
    if (wt.status === null) reasons.push("broken");
    const item: HomeItem = {
      wt,
      id,
      reasons,
      prMark,
      lastActive: wt.status?.last_commit_time ?? 0,
      summary: null,
    };
    const raw = s.sessions.get(id)?.last_summary;
    if (raw) item.summary = summarizeText(raw);
    if (agent === "exited" && status) item.exitLabel = status.label;
    if (reasons.length > 0) needs.push(item);
    else if (agent === "working") working.push(item);
    else rest.push(item);
  }
  // Newest first within each: what changed last is what you were last on.
  const byRecent = (a: HomeItem, b: HomeItem) => b.lastActive - a.lastActive;
  needs.sort(byRecent);
  working.sort(byRecent);
  rest.sort(byRecent);
  return { needs, working, recent: rest.slice(0, RECENT_LIMIT) };
}

/** "Good morning" and so on, by the local hour. */
export function greeting(date = new Date()): string {
  const h = date.getHours();
  if (h < 5) return "Working late";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}
