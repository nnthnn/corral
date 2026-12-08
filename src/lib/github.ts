import { useStore } from "../store";
import type { GhState, GithubCapability } from "../types";
import { invoke } from "./tauri";

/** Whether `cap` describes a working GitHub setup for the repo it was asked
 * about — `gh` present, signed in, and a GitHub remote — so a surface should
 * render its normal PR UI rather than an explanation. */
export function githubUsable(
  cap: GithubCapability | null | undefined,
): cap is GithubCapability {
  return cap?.state === "ready";
}

/** Whether this is a state the user can fix by installing or signing in to
 * `gh` (`missing`, `unauthenticated`, `broken`) — as opposed to `ready` or a
 * benign `no_remote`, where suggesting `gh auth login` would be noise. */
export function githubNeedsGh(cap: GithubCapability | null): boolean {
  return !!cap && cap.state !== "ready" && cap.state !== "no_remote";
}

/** Whether a repo with no PR view has a GitHub remote at all — `false` for
 * `no_remote` (definitively not a GitHub project), `null` when nothing has
 * been probed yet (so callers can wait rather than guess). */
export function githubHasTarget(cap: GithubCapability | null): boolean | null {
  if (!cap) return null;
  return cap.state !== "no_remote";
}

/** The headline for a capability that isn't usable — short enough for a
 * banner or a settings row. `null` when there is nothing to say (`ready`, or
 * not probed yet). */
export function githubHeadline(cap: GithubCapability | null): string | null {
  switch (cap?.state) {
    case undefined:
    case null:
    case "ready":
      return null;
    case "no_remote":
      return "No GitHub remote";
    case "missing":
      return "GitHub CLI not found";
    case "unauthenticated":
      return "GitHub CLI not signed in";
    case "broken":
      return "GitHub CLI isn't working";
  }
}

/** A one-line tone for the Settings row: what was found, in the user's terms.
 * Separate from `detail` (the fix) so the row can lead with the state. */
export function githubStatusLine(cap: GithubCapability): string {
  const at = cap.path ? ` at ${cap.path}` : "";
  switch (cap.state) {
    case "ready":
      return cap.account
        ? `Signed in as ${cap.account}${at}`
        : `Signed in${at}`;
    case "missing":
      return "Not installed";
    case "unauthenticated":
      return `Installed${at}, not signed in`;
    case "broken":
      return `Found${at}, but it can't run`;
    case "no_remote":
      return "Installed and signed in";
  }
}

/** Whether the capability's `detail` should be shown as an actionable fix
 * (a `warn` paragraph) rather than a neutral explanation. */
export function githubIsProblem(state: GhState): boolean {
  return state !== "ready" && state !== "no_remote";
}

/** In-flight dedupe: the PR pane's empty state, Settings and the prepare flow
 * can all ask at once, and each call is a few subprocesses on the backend
 * (cached there for a minute, so this only saves the IPC round trip). */
let pending: Promise<GithubCapability> | null = null;

/** Probe GitHub availability for `project` (or the machine, when omitted).
 * Never rejects: a probe corral can't complete is reported as an unknown
 * capability, so a UI surface shows its normal state instead of an error that
 * says nothing. */
export function fetchGithubCapability(
  project?: string,
): Promise<GithubCapability> {
  if (pending && project === undefined) {
    // Only the machine-wide probe is shared: a per-project one carries a
    // different answer's `no_remote` downgrade, so sharing it would leak one
    // repo's verdict onto another.
    return pending;
  }
  // `Promise.resolve()` around the call on purpose: the return value is
  // unwrapped before use (a quick install/selection path can produce it
  // synchronously), and a host that hands back `undefined` — a mocked
  // `invoke` in tests, a Tauri build without this command — must degrade to
  // the unknown answer below rather than throwing out of a fire-and-forget
  // caller at startup.
  const call: Promise<GithubCapability> = Promise.resolve(
    invoke("github_capability", {
      project: project ?? null,
    }),
  )
    .catch((err) => {
      console.error("github_capability failed:", err);
      // "We couldn't ask" — the caller treats it as unknown, not as broken.
      const unknown: GithubCapability = {
        state: "ready",
        path: null,
        version: null,
        detail: "",
        account: null,
      };
      return unknown;
    })
    .finally(() => {
      if (project === undefined) pending = null;
    });
  if (project === undefined) pending = call;
  return call;
}

/** Open Settings at its GitHub section. The header's warning and the PR pane's
 * empty state both point here — the one place that says how to fix it. */
export function openGithubSettings(): void {
  useStore.setState({ settingsOpen: true, settingsSection: "github" });
}

/** Probe `project`'s GitHub availability into `AppState.github`. Fired on
 * worktree selection (`syncSelectedWorktree`) and when Settings opens; not
 * awaited by either, since every surface that reads it has a neutral state
 * for `null`. A newer probe simply overwrites an older one — the answer is
 * machine-wide except for the repo-level `no_remote` downgrade, and the most
 * recent question is the one on screen. */
export function refreshGithubCapability(project?: string): void {
  void fetchGithubCapability(project).then((cap) => {
    useStore.setState({ github: cap });
  });
}

/** The "why is there no PR tab?" hint for a selected worktree, or `null` when
 * there's nothing to explain.
 *
 * Deliberately narrow, so it can't become noise:
 * - only when the worktree has a remote at all (`wt.status?.has_remote`): a
 *   local-only repo has no PRs by design and `corral doctor` covers the rest;
 * - only for a fixable `gh` (`missing`/`unauthenticated`/`broken`) or
 *   `no_remote`, never for a usable `gh` that simply hasn't opened a PR yet;
 * - never when this app-run has already answered the PR question (`prKnown`)
 *   — a confirmed "no PR yet" is a different story, and a PR being merged and
 *   removed is the normal end of a worktree's life.
 *
 * `cap` is `null` until the probe answers; callers pass what they have. */
export function githubPrHint(
  cap: GithubCapability | null,
  wt: { status?: { has_remote: boolean } | null },
  prKnown: boolean,
): GithubCapability | null {
  if (!cap || prKnown || !wt.status?.has_remote) return null;
  // A usable gh in a repo with a GitHub remote means "no PR yet" is the
  // honest answer — nothing to explain.
  if (cap.state === "ready") return null;
  return cap;
}
