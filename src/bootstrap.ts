import { listen } from "@tauri-apps/api/event";
import { initBrowserPreview } from "./lib/browser-events";
import { loadAll } from "./lib/data";
import { refreshGithubCapability } from "./lib/github";
import { initNotifications } from "./lib/notifications";
import { initProvisioning } from "./lib/provisioning-events";
import { initRun } from "./lib/run-events";
import { loadSettings } from "./lib/settings";
import { invoke } from "./lib/tauri";
import { windowChromeKind } from "./lib/window-chrome";
import { initWorktreeWatch } from "./lib/worktree-watch-events";
import { useStore } from "./store";

/** Everything `ui/app.ts`'s `initApp()` used to do that isn't rendering a
 * component: load persisted settings, request notification permission, wire
 * the backend's filesystem-watch event, and do the initial worktree load.
 * Called once from `main.tsx`, after the initial React render. */
export async function bootstrap(): Promise<void> {
  // Asked first and not awaited: the answer drives the window's top-left
  // layout (macOS's traffic-light insets), so waiting behind `loadSettings`
  // let the window paint neutral and then reflow once settings arrived.
  // `windowChromeKind` never rejects — it resolves `null` on any failure.
  const chromeKind = windowChromeKind();
  await loadSettings();
  chromeKind.then((kind) =>
    useStore.setState({
      needsCustomChrome: kind === "close-only",
      macosOverlayTitleBar: kind === "macos",
    }),
  );
  initNotifications();
  invoke("home_dir")
    .then((homeDir) => useStore.setState({ homeDir: homeDir ?? undefined }))
    .catch(() => {
      /* path display just falls back to the full path */
    });
  windowChromeKind().then((kind) =>
    useStore.setState({
      needsCustomChrome: kind === "close-only",
      macosOverlayTitleBar: kind === "macos",
    }),
  );
  // Backend watches ~/source for renames/creates/removes done outside the
  // GUI (e.g. an agent running `corral rename` in its own PTY) and emits
  // this whenever something changes, so the sidebar catches up without a
  // manual refresh.
  await listen("fs-changed", () => loadAll());
  await initWorktreeWatch();
  await initBrowserPreview();
  await initProvisioning();
  await initRun();
  await loadAll();
  // One machine-wide `gh` verdict at startup, so the PR tab's notice is ready
  // the first time a worktree is looked at. Worktree selection asks again with
  // that worktree's project (lib/github.ts); this just avoids a beat of
  // "unknown" on launch. Fire-and-forget: nothing blocks on it.
  refreshGithubCapability();
}
