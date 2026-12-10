import { currentWt, useStore } from "../store";
import type { GhState, GithubCapability } from "../types";
import { githubFor } from "./github";

/** Which ticketing system the ticket picker (and anything else that needs
 * issues) resolves to for one project.
 *
 * Derived, not stored: Linear wins whenever a key is configured — the user
 * said so by adding one — and GitHub (via `gh`, the same integration the PR
 * tab uses) is the default for everyone else. A single source per project is
 * the assumption: a workspace with a Linear token uses Linear, not a chooser
 * between both.
 *
 * The Linear side never needs the network: whether a key exists is already in
 * `Settings.linear_api_key_set`. The GitHub side reads the capability slot
 * that is tagged with the project it answers for (`githubFor`), so a stale
 * answer for another project can't pick GitHub here.
 *
 * `none` means neither source can work *yet* — nothing probed GitHub and no
 * Linear key — so the picker can explain rather than show an empty list. */
export type TicketSource =
  | { kind: "linear" }
  | { kind: "github" }
  | { kind: "none"; reason: GhState | "unknown"; detail: string };

/** The linear-side inputs this needs: whether a key is stored. */
type LinearState = { linear_api_key_set: boolean };

/** A sentence for a non-ready GitHub capability. Mirrors `githubHeadline`/
 * `githubStatusLine`, which are shaped for Settings' rich rows; these are
 * the picker's one-liners. */
function githubReason(cap: GithubCapability | null): string {
  // Every reason names both ways out, because the picker has two sources: fix
  // `gh`, *or* add a Linear key in Settings (which takes priority). Naming
  // only the GitHub half would send a Linear user to install a tool they
  // don't need.
  const linear =
    "Alternatively, add a Linear API key under Settings to search Linear tickets instead.";
  if (!cap) {
    return `GitHub hasn't been checked for this project yet. ${linear}`;
  }
  switch (cap.state) {
    case "no_remote":
      return `This project has no GitHub remote, so it has no GitHub issues. ${linear}`;
    case "missing":
      return `GitHub issues need the \`gh\` CLI. Install it, then reopen this picker. ${linear}`;
    case "unauthenticated":
      return `\`gh\` is installed but not signed in. Run \`gh auth login\`, then reopen this picker. ${linear}`;
    case "broken":
      return `${cap.detail || "The `gh` CLI can't run on this machine."} ${linear}`;
    case "ready":
      return "";
  }
}

/** `github: true` when GitHub can answer for this project; otherwise why not. */
export function ticketSourceFor(
  linear: LinearState,
  cap: GithubCapability | null,
): TicketSource {
  if (linear.linear_api_key_set) return { kind: "linear" };
  // `githubUsable` is a type predicate, which would narrow `cap` to `null` in
  // this branch — where its state is exactly what the `none` reason needs.
  if (cap?.state === "ready") return { kind: "github" };
  return {
    kind: "none",
    reason: cap?.state ?? "unknown",
    detail: githubReason(cap),
  };
}

/** The selected worktree's ticket source — the store read `ticketSourceFor`
 * needs, for surfaces that label the action ("Attach GitHub issue" vs
 * "Attach Linear ticket") and don't already have the capability. */
export function useTicketSource(): TicketSource {
  const keySet = useStore((s) => s.settings.linear_api_key_set);
  const cap = useStore((s) => {
    const wt = currentWt(s);
    return wt ? githubFor(s.github, wt.project) : null;
  });
  // A fresh object from a store selector would compare unequal on every write
  // (zustand's default `Object.is`), re-rendering the caller continuously, so
  // the options are selected separately and combined here.
  return ticketSourceFor({ linear_api_key_set: keySet }, cap);
}
