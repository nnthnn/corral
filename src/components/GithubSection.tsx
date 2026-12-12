import { Check, ExternalLink, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import {
  fetchGithubCapability,
  forgetGithubCapability,
  githubHeadline,
  githubIsProblem,
  githubStatusLine,
} from "../lib/github";
import { matchSetting, useSearchQuery } from "../lib/settings-search";
import { invoke } from "../lib/tauri";
import { currentWt, useStore } from "../store";
import type { GithubCapability } from "../types";
import { Button } from "./Button";
import styles from "./SettingsForm.module.css";

/** The words this section answers to in search, kept next to the component
 * so a renamed section can't drift away from what a search for it should
 * find. Its group comes from the form (`group`), which owns the headings. */
const GITHUB_KEYWORDS = "github gh";

/** Settings' GitHub section: what corral found, and what to do about it.
 *
 * `gh` used to be discoverable only by running `corral doctor`; the PR tab
 * simply never appeared when it was missing or signed out, which is
 * indistinguishable from "this branch has no PR" (DEV-69). This is the one
 * place that says the state out loud, names the fix, and reports which GitHub
 * repository the app is pointed at — so a user can tell "my repo isn't on
 * GitHub" apart from "my `gh` is broken".
 *
 * Machine-wide and read-only: it asks the backend (`github_capability`, whose
 * answer `corral doctor` reports and the PR tab's notice reads) and offers a
 * re-check, because signing in happens in a terminal. It never stores a token
 * and never requires `gh`. */
export function GithubSection({
  group,
}: {
  /** The Settings section this row sits in (`"integrations"`), tagged on the
   * row as `data-settings-field` so the form can hide that section's heading
   * when a search leaves nothing under it. */
  group?: string;
}) {
  // This row isn't a `SettingsField` (it mounts unconditionally, since its
  // probes feed the header warning), so it applies search itself: hidden
  // when the query matches none of its keywords.
  const matched = matchSetting(GITHUB_KEYWORDS, useSearchQuery()).shown;
  const headingId = useId();
  // The repo the *selected* worktree belongs to. A worktree's remotes are the
  // project's, so this answers "is this project on GitHub?" without flipping
  // as the user switches pens. With nothing selected the line is omitted
  // rather than guessing about some other project.
  const project = useStore((s) => currentWt(s)?.project ?? null);
  const [cap, setCap] = useState<GithubCapability | null>(null);
  const [repoOnGithub, setRepoOnGithub] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(true);

  const recheck = useCallback(async () => {
    setChecking(true);
    // The point of "Re-check" is "I just ran `gh auth login`, look again", so
    // this must not go through `fetchGithubCapability`'s reuse window: ask the
    // command directly. (The backend's own `gh` probe cache is 60s, so a
    // re-check inside that window reports the same, still-correct verdict; a
    // sign-in made after it shows up. A failed probe leaves the last answer on
    // screen rather than blanking the row.)
    forgetGithubCapability();
    try {
      const fresh = await invoke("github_capability", { project: null });
      setCap(fresh);
      // Keep the store's machine-wide answer in step, so the PR tab's notice
      // and the header warning don't keep arguing with this row. Tagged
      // `null` (the machine-wide question) so no worktree reads it as its
      // own project's verdict — those ask per project.
      useStore.setState({ github: { project: null, cap: fresh } });
    } catch (err) {
      console.error("github_capability failed:", err);
    } finally {
      setChecking(false);
    }
  }, []);

  // A deep link here (`openGithubSettings`) needs nothing from this
  // component: `SettingsForm` owns the request (it scrolls to Integrations
  // and clears it), and the effect below already re-checks `gh` on every open
  // of Settings, which is when a deep link arrives.

  // Ask every time Settings opens: the `gh` verdict can go stale while the
  // dialog is closed (a user signing in in a terminal, an install, or a repo
  // gaining a remote). The machine-wide half doesn't change with the project;
  // only the remote line does.
  useEffect(() => {
    void recheck();
    if (!project) {
      setRepoOnGithub(null);
      return;
    }
    let cancelled = false;
    void fetchGithubCapability(project).then((found) => {
      if (!cancelled) setRepoOnGithub(found.state !== "no_remote");
    });
    return () => {
      cancelled = true;
    };
  }, [project, recheck]);

  const problem = !!cap && githubIsProblem(cap.state);
  // `no_remote` is about the selected *project*, and it's benign: `gh` itself
  // is installed and signed in. The left column already says the project has
  // no GitHub remote, so the chip reports on `gh` alone and reads the same as
  // `ready`, rather than a green check beside "No GitHub remote".
  const ghHealthy =
    !!cap && (cap.state === "ready" || cap.state === "no_remote");
  const headline = ghHealthy ? null : githubHeadline(cap);

  return (
    <section
      data-settings-field={group ?? undefined}
      hidden={group ? !matched : undefined}
      aria-labelledby={headingId}
      className={styles.githubSection}
    >
      {/* A settings row, like the field rows around it: name and explanation
          in the left column, the live state and its action in the right. */}
      <div className={styles.fieldLabel}>
        <h3 id={headingId} className={styles.fieldName}>
          GitHub
        </h3>
        <p className={styles.fieldHint}>
          PRs, CI checks and merge run on the <code>gh</code> CLI. Corral never
          stores a GitHub token.
        </p>
        {/* Whether *this* project can use any of that, so "my repo isn't on
            GitHub" reads differently from "my gh is broken". */}
        {project && repoOnGithub !== null && (
          <p className={styles.fieldHint}>
            {repoOnGithub ? (
              <>
                <code>{project}</code> is on GitHub, so its worktrees get a PR
                tab.
              </>
            ) : (
              <>
                <code>{project}</code> has no GitHub remote, so its worktrees
                have no PR tab. Everything else works normally.
              </>
            )}
          </p>
        )}
      </div>
      <div className={styles.githubStatus}>
        {!cap ? (
          <span className="text-muted">{checking ? "Checking…" : "—"}</span>
        ) : (
          <>
            {/* The verdict as a tinted chip, then the detail it refers to. */}
            <span
              className={
                problem ? styles.githubChipProblem : styles.githubChipOk
              }
            >
              {problem ? (
                <TriangleAlert size={11} aria-hidden />
              ) : (
                <Check size={11} aria-hidden />
              )}
              {headline ??
                (cap.account ? `signed in as ${cap.account}` : "signed in")}
            </span>
            {/* Healthy: the chip already says signed in, so the line under it
                is just which `gh` answered. A problem gets what was found and
                the backend's fix ("Not found on PATH. Install it from…"),
                in prose rather than the version line's monospace. */}
            {headline === null ? (
              <span className={styles.githubDetail}>
                {[cap.version && `gh ${cap.version}`, cap.path]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            ) : (
              <span className={styles.githubFix}>
                {problem && cap.detail ? cap.detail : githubStatusLine(cap)}
              </span>
            )}
            <Button
              type="button"
              variant="default"
              className="mt-1"
              onClick={() => void recheck()}
              disabled={checking}
            >
              {checking ? "Checking…" : "Re-check"}
            </Button>
          </>
        )}
        {cap?.state === "missing" && (
          <a
            href="https://cli.github.com"
            target="_blank"
            rel="noreferrer"
            className={styles.sectionLink}
          >
            Install gh <ExternalLink size={12} />
          </a>
        )}
      </div>
    </section>
  );
}
