import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Check, Copy, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { matchSetting, useSearchQuery } from "../lib/settings-search";
import { invoke } from "../lib/tauri";
import type { CliLinkStatus } from "../types";
import { Button } from "./Button";
import styles from "./SettingsForm.module.css";

/** The directory a link path lives in — `/usr/local/bin/corral` →
 * `/usr/local/bin`. Used for the "isn't writable" hint instead of a
 * hardcoded `/usr/local/bin`, so the sentence can't contradict the command
 * above it if `cli_install::LINK_DIR` ever moves. */
export function linkDir(link: string): string {
  const slash = link.lastIndexOf("/");
  return slash > 0 ? link.slice(0, slash) : link;
}

/** Words this row answers to in search, kept next to the component so a
 * renamed row can't drift from what a search for it should find. Exported so
 * the row's test can pin them without restating the string. */
export const CLI_KEYWORDS =
  "cli command line terminal path symlink usr local bin install";

/** Settings' CLI row (macOS only): whether `corral` is callable from the
 * user's own shell.
 *
 * The `.dmg` ships the CLI inside the bundle and corral puts it on the PATH
 * of the agent sessions *it* spawns, but the user's terminal doesn't know
 * about it until `/usr/local/bin/corral` points at it. This is the same
 * shape Zed uses for `/usr/local/bin/zed`, except Zed ships a separate
 * launcher as the symlink target while corral's `Contents/MacOS/corral` is
 * already a pure CLI, so the link points at it directly. This row shows one
 * of four states and the one action that fits it:
 *
 * - `missing` / `stale`: a one-click "Install CLI" when `/usr/local/bin` is
 *   writable (the Homebrew-owned-Mac case), otherwise the copyable
 *   `sudo ln -sf …` command. Stale (a link to an old copy of the app) is the
 *   same fix: the link is replaced, never duplicated.
 * - `linked`: a green chip and the path it points at, no action.
 * - `foreign`: something that isn't a symlink is there (a `cargo install`
 *   copy, or a directory, say). Corral won't overwrite it; the row says so
 *   and offers a copyable `sudo rm`, a Re-check, and "Install CLI" once the
 *   path is free again.
 *
 * The button calls `install_cli_link`, which creates the link itself when the
 * directory is writable; the backend is the one that enforces "never replace
 * a regular file". The `sudo` fallback is shown as text in a copyable block,
 * never executed: this app doesn't type into a terminal for you. The hint
 * beside it names the directory derived from `status.link` (`linkDir`), so
 * it can't disagree with the command it sits above if `LINK_DIR` moves.
 *
 * Unlike `GithubSection`, the row mounts only when the backend says this
 * platform has the action (`platform_defaults.cli_link_supported`), so it
 * never flashes "Not on PATH" over a Linux `.deb` that already ships
 * `/usr/bin/corral`. */
export function CliLinkSection({
  group,
  supported,
}: {
  /** The Settings section this row sits in (`"editor-terminal"`), tagged on
   * the row as `data-settings-field` so the form can hide that section's
   * heading when a search leaves nothing under it. */
  group?: string;
  /** `platform_defaults.cli_link_supported`: false off macOS. The row isn't
   * rendered then — the `.deb`/`.rpm` already ship `/usr/bin/corral`. */
  supported: boolean;
}) {
  const query = useSearchQuery();
  const matched = matchSetting(CLI_KEYWORDS, query).shown;
  const headingId = useId();
  const [status, setStatus] = useState<CliLinkStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A failed initial `cli_link_status` used to be logged only, leaving the
  // row on "Checking…" forever with no way out but reopening Settings.
  // Keep a load error separate from action errors so the "Checking…" branch
  // can show it with a Retry button.
  const [loadError, setLoadError] = useState<string | null>(null);
  // The Copy button's "Copied ✓" confirmation timer. Kept in a ref so a
  // second click within the window re-arms it rather than cutting the first
  // one short, and so unmounting clears it instead of firing into a gone
  // component.
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    },
    [],
  );
  // Ask on open: the link can be created or removed from a terminal while
  // the panel is closed, and a moved bundle leaves it stale. Reads are
  // read-only; a failed one leaves the row on "Checking…" rather than
  // inventing a state.
  /** Re-read after the user may have changed the path outside corral (the
   * foreign-file `sudo rm`, then Re-check). Not an effect on a counter:
   * button handlers here call it directly, as `GithubSection` does.
   *
   * `keepError` is for the install `catch`: a failed `install_cli_link`
   * call sets an error *and* re-reads the link, and that re-read must not
   * wipe the message it is answering for. The Re-check button's own click
   * clears it: a fresh successful read is the new truth. */
  const recheck = useCallback(async (keepError = false) => {
    if (!keepError) setError(null);
    try {
      // One round trip: success replaces the status and drops a load error;
      // failure while the row has never loaded *is* the load error the row
      // shows with Retry (a failure after a status is known only logs, so
      // the previous state stays on screen).
      setStatus(await invoke("cli_link_status"));
      setLoadError(null);
    } catch (err) {
      console.error("cli_link_status failed:", err);
      setLoadError(String(err));
    }
  }, []);

  // Ask on open: the link can be created or removed from a terminal while
  // the panel is closed, and a moved bundle leaves it stale. (The effect
  // ignores a response that lands after unmount.)
  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    invoke("cli_link_status")
      .then((fresh) => {
        if (!cancelled) {
          setStatus(fresh);
          setLoadError(null);
        }
      })
      .catch((err) => {
        console.error("cli_link_status failed:", err);
        if (!cancelled) setLoadError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [supported]);

  const install = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await invoke("install_cli_link");
      setStatus(outcome.status);
      // `install_in` can error after the swap already landed (a rename
      // refused over a path that changed under it): `linked` is the
      // authoritative answer, so a "succeeded but reports failure" outcome
      // shouldn't paint an error under the green chip.
      if (!outcome.linked && outcome.message) setError(outcome.message);
    } catch (err) {
      setError(String(err));
      // Re-read the link so a stale "Install CLI" button can't sit over the
      // state the backend already settled — without clearing the error this
      // catch just set.
      await recheck(true);
    } finally {
      setBusy(false);
    }
  }, [recheck]);

  const copy = useCallback(async (command: string) => {
    try {
      await writeText(command);
      setCopied(true);
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => {
        copiedTimer.current = null;
        setCopied(false);
      }, 2000);
    } catch (err) {
      setError(String(err));
    }
  }, []);

  // Unsupported platforms (Linux/Windows): the `.deb`/`.rpm` already put
  // `/usr/bin/corral` on PATH, and there is no `/usr/local/bin` convention to
  // manage. Nothing to render is the honest answer.
  if (!supported) return null;

  // Normal macOS backends always answer `supported: true`; this branch is
  // for the rare `spawn_blocking` join-error fallback in `cli_link_status`,
  // which substitutes an unsupported status if the task panicked. Without
  // it, every state branch below would be false and the row would sit on
  // "Checking…" forever — so say so plainly.
  if (status && !status.supported) {
    return (
      <section
        data-settings-field={group ?? undefined}
        hidden={group ? !matched : undefined}
        aria-labelledby={headingId}
        className={styles.githubSection}
      >
        <div className={styles.fieldLabel}>
          <h3 id={headingId} className={styles.fieldName}>
            Command-line tool
          </h3>
          <p className={styles.fieldHint}>
            Linking the CLI into <code>{linkDir(status.link)}</code> isn&apos;t
            available in this build.
          </p>
        </div>
        <div className={styles.githubStatus}>
          <span className={styles.githubChipMuted}>Unavailable</span>
        </div>
      </section>
    );
  }

  const linked = status?.state === "linked";
  const foreign = status?.state === "foreign";
  const needsLink = status?.state === "missing" || status?.state === "stale";
  const canDirect = needsLink && status?.can_install && !!status.target;
  const command = needsLink ? status?.sudo_command : null;
  // A build with no bundled CLI to link (a dev/unbundled build — see
  // `bin::bundled_cli`) has nothing to install; say so rather than showing
  // a dead Install button or a `ln -sf` pointing at `None`.
  const noTarget = !!status && !status.target;
  // The backend builds and quotes the removal command (`-r` for a
  // directory); the row doesn't rebuild it, so the two can't drift.
  const foreignCommand = foreign ? (status?.foreign_rm_command ?? null) : null;

  let chipText = "Checking…";
  let chipTone: "ok" | "problem" | "muted" = "muted";
  if (status) {
    switch (status.state) {
      case "linked":
        chipText = "On your PATH";
        chipTone = "ok";
        break;
      case "missing":
        chipText = "Not on PATH";
        chipTone = "problem";
        break;
      case "stale":
        chipText = "Stale link";
        chipTone = "problem";
        break;
      case "foreign":
        chipText = "Another corral is on PATH";
        chipTone = "problem";
        break;
    }
  }

  return (
    <section
      data-settings-field={group ?? undefined}
      hidden={group ? !matched : undefined}
      aria-labelledby={headingId}
      className={styles.githubSection}
    >
      <div className={styles.fieldLabel}>
        <h3 id={headingId} className={styles.fieldName}>
          Command-line tool
        </h3>
        <p className={styles.fieldHint}>
          Run <code>corral</code> from your own shell. Agent sessions already
          have it on their PATH.
        </p>
        {foreign && (
          <p className={styles.fieldHint}>
            <code>{status.link}</code> isn&apos;t a symlink. Corral leaves it
            alone.
          </p>
        )}
        {status?.state === "stale" && status.current_target && (
          <p className={styles.fieldHint}>
            <code>{status.link}</code> points at{" "}
            <code>{status.current_target}</code>, not this install.
          </p>
        )}
      </div>
      <div className={styles.githubStatus}>
        {!status ? (
          loadError ? (
            <>
              <span className={styles.githubChipProblem}>
                <TriangleAlert size={11} aria-hidden />
                Couldn&apos;t check
              </span>
              <span className={styles.githubFix}>
                The CLI link status couldn&apos;t be read: {loadError}
              </span>
              <Button
                type="button"
                variant="default"
                onClick={() => {
                  setLoadError(null);
                  void recheck();
                }}
              >
                Retry
              </Button>
            </>
          ) : (
            <span className="text-muted">Checking…</span>
          )
        ) : (
          <>
            <span
              className={
                chipTone === "ok"
                  ? styles.githubChipOk
                  : chipTone === "problem"
                    ? styles.githubChipProblem
                    : styles.githubChipMuted
              }
            >
              {chipTone === "ok" ? (
                <Check size={11} aria-hidden />
              ) : chipTone === "problem" ? (
                <TriangleAlert size={11} aria-hidden />
              ) : null}
              {chipText}
            </span>
            {linked ? (
              <span className={styles.githubDetail}>
                {status.link} → {status.target}
              </span>
            ) : noTarget ? (
              <span className={styles.githubFix}>
                This build has no bundled corral CLI to link. Build the CLI
                first.
              </span>
            ) : foreign ? (
              <>
                {/* A regular file at the link path is the user's (a
                    cargo-install copy, a hand-placed binary). Corral never
                    overwrites it; suggest removing it first, as a copyable
                    command, not a button. The status still says `foreign`
                    after the rm (nothing else moved it), so the row also
                    carries a Re-check to pick up the now-empty path. */}
                <span className={styles.githubFix}>
                  Corral won&apos;t replace something that isn&apos;t a symlink.
                  Remove it first, then re-check to link this install.
                </span>
                <Button
                  type="button"
                  variant="default"
                  // The removal happened in the user's terminal, so the only
                  // fresh answer is another `cli_link_status` read.
                  onClick={() => void recheck()}
                >
                  Re-check
                </Button>
                {foreignCommand && (
                  <div className={styles.cliCommandRow}>
                    <code className={styles.githubDetail}>
                      {foreignCommand}
                    </code>
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label="Copy remove command"
                      onClick={() => void copy(foreignCommand)}
                    >
                      <Copy size={14} aria-hidden />
                    </Button>
                  </div>
                )}
              </>
            ) : canDirect ? (
              <Button
                type="button"
                variant="default"
                className="mt-1"
                onClick={() => void install()}
                disabled={busy}
              >
                {busy ? "Installing…" : "Install CLI"}
              </Button>
            ) : (
              command && (
                <>
                  <div className={styles.cliCommandRow}>
                    <code className={styles.githubDetail}>{command}</code>
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label="Copy command"
                      onClick={() => void copy(command)}
                    >
                      {copied ? (
                        <Check size={14} aria-hidden />
                      ) : (
                        <Copy size={14} aria-hidden />
                      )}
                    </Button>
                  </div>
                  <span className={styles.githubFix}>
                    <code>{linkDir(status.link)}</code> isn&apos;t writable by
                    Corral. Run this once in a terminal, or copy it.
                  </span>
                </>
              )
            )}
            {error && <span className={styles.githubFix}>{error}</span>}
          </>
        )}
      </div>
    </section>
  );
}
