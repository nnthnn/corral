import { Check, ExternalLink, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  fetchGithubCapability,
  forgetGithubCapability,
  githubHeadline,
  githubIsProblem,
  githubStatusLine,
} from "../lib/github";
import {
  matchSetting,
  type SettingsPage,
  settingsPageForSection,
  useSearchQuery,
} from "../lib/settings-search";
import { invoke } from "../lib/tauri";
import { currentWt, useStore } from "../store";
import type { GithubCapability } from "../types";
import { Button } from "./Button";
import styles from "./SettingsForm.module.css";

/** The group this section belongs to in Settings, and the words it answers
 * to in search — kept next to the component so a renamed section can't drift
 * away from what a search for it should find. */
const GITHUB_GROUP = "diagnostics";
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
  page,
  searching,
  group,
}: {
  /** Which Settings page is showing, so the "open GitHub settings" request
   * only scrolls once this section is visible. */
  page?: SettingsPage;
  /** Search shows both pages, so the section is visible regardless. */
  searching?: boolean;
  /** The settings group this section belongs to, for the form's heading
   * visibility (see `GroupHeading`). */
  group?: string;
}) {
  // Search also decides whether the section itself survives: it belongs to
  // the Diagnostics group, so a query that matches neither it nor the Copy
  // button must hide it too (see `data-settings-field` below). This section
  // mounts unconditionally (its probes feed the header warning), so unlike the
  // fieldsets it has to filter itself.
  const matched = matchSetting(GITHUB_KEYWORDS, useSearchQuery()).shown;
  const visible =
    (searching || page === settingsPageForSection("github")) && matched;
  const headingId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  // The repo the *selected* worktree belongs to. A worktree's remotes are the
  // project's, so this answers "is this project on GitHub?" without flipping
  // as the user switches pens — and with nothing selected, the row is omitted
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

  // `openGithubSettings` (the header warning, the PR tab's notice) sets
  // `settingsSection`, and `SettingsForm` turns that into "open on the
  // Advanced page" and clears it. This section lives on that page, and the
  // page switch is a `hidden` attribute rather than a remount, so wait until
  // the section is actually visible before scrolling — a hidden element
  // measures zero. `visible` is the dependency because it flips when
  // `SettingsForm` pages over, and the request itself lives in the store.
  useEffect(() => {
    const section = sectionRef.current;
    // A search leaves the section mounted and visible but unrelated to the
    // request, so it must not swallow it.
    if (!section || !visible || searching) return;
    if (useStore.getState().settingsSection !== "github") return;
    useStore.setState({ settingsSection: null });
    section.scrollIntoView({ block: "start" });
    void recheck();
  }, [recheck, visible, searching]);

  // Ask once per project, and every time Settings opens: the `gh` verdict can
  // go stale while the dialog is closed (a user signing in in a terminal, an
  // install, or a repo gaining a remote), and this is the surface that should
  // be right when it appears. The machine-wide half doesn't change with the
  // project; only the remote line does.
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

  const headline = githubHeadline(cap);
  const problem = !!cap && githubIsProblem(cap.state);

  return (
    <section
      ref={sectionRef}
      data-settings-field={group ? GITHUB_GROUP : undefined}
      hidden={group ? !matched : undefined}
      aria-labelledby={headingId}
      className={styles.githubSection}
    >
      <h3 id={headingId} className={styles.columnHeading}>
        GitHub
      </h3>
      <p className={styles.statusRow}>
        {!cap ? (
          <span className="text-muted">{checking ? "Checking…" : "—"}</span>
        ) : (
          <>
            {problem ? (
              <TriangleAlert size={14} className="text-warning" />
            ) : (
              <Check size={14} className="text-success" />
            )}
            {/* One line, three slots: what this says, the detail, and the
                version pinned to the right edge. The version used to trail the
                sentence with a `·` separator, so it landed wherever the
                sentence happened to end and its `code` box sat off the text
                baseline — a badge floating in the middle of a paragraph. */}
            <span className={styles.statusLine}>
              <span className="min-w-0">
                <span className="font-medium">{headline}</span>
                {" — "}
                {githubStatusLine(cap)}
              </span>
              {cap.version && (
                <code className={styles.statusVersion}>gh {cap.version}</code>
              )}
            </span>
          </>
        )}
      </p>
      <div className={styles.statusActions}>
        <Button
          type="button"
          variant="ghost"
          className="px-2 py-1 text-sub"
          onClick={() => void recheck()}
          disabled={checking}
        >
          {checking ? "Checking…" : "Re-check"}
        </Button>
        <a
          href="https://cli.github.com"
          target="_blank"
          rel="noreferrer"
          className={styles.sectionLink}
        >
          Install gh <ExternalLink size={12} />
        </a>
      </div>
      <p className="hint">
        {problem ? (
          <>
            {cap?.detail} The PR tab, CI checks, merge, and the GitHub issue
            picker need an authenticated <code>gh</code>; worktrees, agents,
            Run, and diffs don't. corral never stores a GitHub token.
          </>
        ) : (
          <>
            The PR tab, CI checks, and merge run on the <code>gh</code> CLI and
            need a GitHub remote. corral never stores a GitHub token, and
            everything else in corral works without <code>gh</code>.
          </>
        )}
      </p>
      {project && repoOnGithub !== null && (
        <p className="hint">
          {repoOnGithub ? (
            <>
              <code>{project}</code> is on GitHub — its worktrees can open and
              track pull requests.
            </>
          ) : (
            <>
              <code>{project}</code> has no GitHub remote, so its worktrees have
              no PR tab; everything else works normally.
            </>
          )}
        </p>
      )}
    </section>
  );
}
