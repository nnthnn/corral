import { listen } from "@tauri-apps/api/event";
import { initBrowserPreview } from "./lib/browser-events";
import { loadAll } from "./lib/data";
import { refreshGithubCapability } from "./lib/github";
import { initNotifications } from "./lib/notifications";
import { initProvisioning } from "./lib/provisioning-events";
import { initRun } from "./lib/run-events";
import { loadSettings } from "./lib/settings";
import { invoke } from "./lib/tauri";
import { setPlatformIsMac, windowChromeKind } from "./lib/window-chrome";
import { initWorktreeWatch } from "./lib/worktree-watch-events";
import { useStore } from "./store";

/** Everything `ui/app.ts`'s `initApp()` used to do that isn't rendering a
 * component: load persisted settings, request notification permission, wire
 * the backend's filesystem-watch event, and do the initial worktree load.
 * Called once from `main.tsx`, after the initial React render. */
export async function bootstrap(): Promise<void> {
  // Asked first and applied the moment it lands (not after settings), because
  // the answer drives the window's top-left layout (macOS's traffic-light
  // insets): waiting behind `loadSettings` let the window paint neutral and
  // then reflow. Asked exactly once — two calls would race, and a later `null`
  // would flip the macOS insets back off. `windowChromeKind` never rejects; it
  // resolves `null` on any failure.
  void windowChromeKind().then((kind) =>
    useStore.setState({
      needsCustomChrome: kind === "close-only",
      macosOverlayTitleBar: kind === "macos",
    }),
  );
  await loadSettings();
  initNotifications();
  // Compile-time platform facts (the macOS CLI link support and the
  // co-author trailer string) — Settings also asks for them on mount, and
  // the store copy lets other callers read them once at startup. Fire-and-forget
  // like `home_dir` below: a slow call must not hold up the watcher/listener
  // setup or the first worktree load.
  invoke("platform_defaults")
    .then((platform) => {
      useStore.setState({ platform });
      // Recorded outside the store too: `isMacPlatform()` (used by the
      // terminal's ⌘V handling and shortcut rendering) reads it synchronously
      // and isn't React state.
      setPlatformIsMac(platform.is_macos);
    })
    .catch(() => {});
  invoke("home_dir")
    .then((homeDir) => useStore.setState({ homeDir: homeDir ?? undefined }))
    .catch(() => {
      /* path display just falls back to the full path */
    });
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
