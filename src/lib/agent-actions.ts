import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { resetAlertLatch } from "./notifications";
import { invoke } from "./tauri";
import { showError } from "./toasts";

export const agentButtonLabel = (wt: Worktree): string =>
  wt.has_resumable_session ? "Resume agent" : "Start agent";

export async function startAgent(wt: Worktree, fresh = false): Promise<void> {
  const id = wtId(wt);
  // Mirrors `mergeWorktree`'s guard: the button disables itself once
  // `startingIds` includes `id`, but that's a render away — a click landing
  // before the DOM updates would otherwise re-enter this function and fire
  // a second concurrent `start_session` for the same worktree.
  if (useStore.getState().startingIds.has(id)) return;
  if (useStore.getState().sessions.get(id)?.running) return;
  const startingIds = new Set(useStore.getState().startingIds);
  startingIds.add(id);
  useStore.setState({ startingIds });
  try {
    const info = await invoke("start_session", {
      project: wt.project,
      feature: wt.feature,
      fresh,
    });
    // Every start_session spawns a brand-new backend PTY — clear the
    // frontend's cached terminal size so it re-announces the real size to
    // this fresh PTY instead of assuming it's already correctly sized from
    // a previous, now-dead session (see `resetSizeCache`'s doc comment).
    useStore.getState().sessionMgr?.resetSizeCache(id);
    // ...and start the live-output bookkeeping (received-byte count, attach
    // overlap, UTF-8 tail) over at this spawn, so nothing from the previous
    // session leaks into the new one's first bytes.
    useStore.getState().sessionMgr?.trackSession(id, info.session_seq);
    const sessions = new Map(useStore.getState().sessions);
    sessions.set(id, info);
    const notifiedWaiting = new Set(useStore.getState().notifiedWaiting);
    notifiedWaiting.delete(id);
    // A fresh PTY starts a new story: the alert it ends with shouldn't be
    // folded into whatever the previous one last said (`alertWorktree`).
    resetAlertLatch([id]);
    // start_session persists a session id immediately, so this worktree is
    // resumable from now on even before the next loadAll() confirms it.
    const worktrees = useStore
      .getState()
      .worktrees.map((w) =>
        wtId(w) === id ? { ...w, has_resumable_session: true } : w,
      );
    useStore.setState({ sessions, notifiedWaiting, worktrees });
  } catch (err) {
    showError({
      title: "Agent didn't start",
      detail:
        "Check the agent command in Settings. It may not be on your PATH.",
      subject: id,
      output: err,
      action: {
        label: "Open Settings",
        run: () => useStore.setState({ settingsOpen: true }),
      },
    });
  } finally {
    const stillStarting = new Set(useStore.getState().startingIds);
    stillStarting.delete(id);
    useStore.setState({ startingIds: stillStarting });
  }
}

export async function stopAgent(id: string): Promise<void> {
  await useStore.getState().sessionMgr?.stop(id);
}

/** Resume a session that exited without a deliberate stop — same as the
 * toolbar's "Resume agent" button, looked up by session id (e.g. from the
 * terminal pane's inline Restart button). */
export async function restartAgent(id: string): Promise<void> {
  const wt = useStore.getState().worktrees.find((w) => wtId(w) === id);
  if (wt) await startAgent(wt);
}

/** Start a brand new session for a worktree whose `--resume` attempt just
 * failed (the stored session id no longer exists) — called automatically
 * from `SessionManager`'s `onResumeFailed`, so retrying doesn't loop forever
 * on the same stale id. */
export async function restartFresh(id: string): Promise<void> {
  const wt = useStore.getState().worktrees.find((w) => wtId(w) === id);
  if (wt) await startAgent(wt, true);
}

/** Open `wt` in `command` from the Open with catalog. `label` names that app
 * in the error toast. */
export async function openEditor(
  wt: Worktree,
  command: string,
  label: string,
): Promise<void> {
  try {
    await invoke("open_in_zed", { path: wt.path, editorCommand: command });
  } catch (err) {
    showError({
      title: `${label} didn't open`,
      subject: wtId(wt),
      output: err,
      detail: `Make sure \`${command}\` is on your PATH.`,
    });
  }
}

/** Open `wt` in a terminal. Same `command`/`label` story as `openEditor`.
 *
 * On macOS `Terminal`, `iTerm2` and `Warp` are launched through `/usr/bin/open`
 * with a bundle id (or Warp's URL scheme), so the failure toast doesn't suggest
 * adding them to PATH. `ghostty` on macOS is launched as the CLI when it's on
 * PATH and by bundle id (`com.mitchellh.ghostty`) when it isn't — the error
 * says which path failed. */
export async function openTerminal(
  wt: Worktree,
  command: string,
  label: string,
): Promise<void> {
  try {
    await invoke("open_terminal", { path: wt.path, terminalCommand: command });
  } catch (err) {
    showError({
      title: `${label} didn't open`,
      subject: wtId(wt),
      output: err,
      detail: terminalMissingHint(command, err),
    });
  }
}

/** The failure toast's detail for a terminal that didn't open, or `undefined`
 * when the backend's failure came from launching a macOS app bundle (which a
 * PATH entry can't fix). */
function terminalMissingHint(
  command: string,
  err: unknown,
): string | undefined {
  if (bundleLaunchFailure(command, err)) return undefined;
  return `Make sure \`${command}\` is on your PATH.`;
}

/** Whether the backend's error is a macOS `/usr/bin/open` bundle-id failure:
 * `LSCopyApplicationURLsForBundleIdentifier() failed while trying to determine
 * the application with bundle identifier <id>` for a `-b` launch, or
 * `No application knows how to open URL warp://…` for Warp. A PATH spawn
 * failure (`failed to launch <command>: …`) never looks like either.
 *
 * `ghostty` is checked by its bundle id: on macOS the backend only reaches
 * the bundle path when `ghostty` isn't on PATH, and only that path names
 * `com.mitchellh.ghostty`; a CLI spawn error doesn't. */
function bundleLaunchFailure(command: string, err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  if (command === "Warp") return text.includes("warp://");
  const bundleId = terminalBundleId(command);
  return bundleId !== undefined && text.includes(bundleId);
}

/** The macOS bundle id `commands/system.rs::macos_terminal_app` launches for
 * a terminal preset. */
function terminalBundleId(command: string): string | undefined {
  switch (command) {
    case "Terminal":
      return "com.apple.Terminal";
    case "iTerm2":
      return "com.googlecode.iterm2";
    case "ghostty":
      return "com.mitchellh.ghostty";
    default:
      return undefined;
  }
}
