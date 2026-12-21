import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  isPermissionGranted,
  requestPermission,
} from "@tauri-apps/plugin-notification";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrap } from "./bootstrap";
import {
  platformIsMac,
  setPlatformIsMac,
  windowChromeKind,
} from "./lib/window-chrome";
import { useStore } from "./store";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
}));
vi.mock("./lib/window-chrome", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/window-chrome")>();
  return { ...actual, windowChromeKind: vi.fn() };
});

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(listen).mockReset().mockResolvedValue(vi.fn());
  vi.mocked(isPermissionGranted).mockReset().mockResolvedValue(true);
  vi.mocked(requestPermission).mockReset();
  vi.mocked(windowChromeKind).mockReset().mockResolvedValue("none");
});

const MACOS_PLATFORM = {
  cli_link_supported: true,
  co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
  session_output_pull: true,
  is_macos: true,
};

describe("bootstrap", () => {
  it("loads settings, initializes notifications, and loads worktrees", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        notifications_enabled: true,
        terminal_font_size: 13,
        collapsed_groups: [],
        sidebar_collapsed: false,
        changes_collapsed: false,
        extra_instructions: "",
      }) // get_settings
      .mockResolvedValueOnce({
        cli_link_supported: false,
        co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
        session_output_pull: false,
        is_macos: false,
      }) // platform_defaults
      .mockResolvedValueOnce("/home/alice") // home_dir
      .mockResolvedValueOnce("/tmp/icon.png") // notify_icon
      .mockResolvedValueOnce([]) // list_worktrees
      .mockResolvedValueOnce([]); // list_sessions
    await bootstrap();
    expect(useStore.getState().notifyIcon).toBe("/tmp/icon.png");
    expect(useStore.getState().homeDir).toBe("/home/alice");
    expect(listen).toHaveBeenCalledWith("fs-changed", expect.any(Function));
  });

  it("fetches the platform facts at startup without blocking the first load", async () => {
    // Advisory: the store lands once the answer does, and a slow answer
    // doesn't hold up the listener/watcher setup that follows it.
    let settle!: (value: typeof MACOS_PLATFORM) => void;
    vi.mocked(invoke).mockImplementation(((cmd: string) => {
      if (cmd === "get_settings") {
        return Promise.resolve({
          notifications_enabled: true,
          terminal_font_size: 13,
          collapsed_groups: [],
          sidebar_collapsed: false,
          changes_collapsed: false,
          extra_instructions: "",
        });
      }
      if (cmd === "platform_defaults") {
        return new Promise<typeof MACOS_PLATFORM>((resolve) => {
          settle = resolve;
        });
      }
      if (
        cmd === "list_worktrees" ||
        cmd === "list_sessions" ||
        cmd === "list_projects"
      ) {
        return Promise.resolve([]);
      }
      return Promise.resolve(undefined);
    }) as typeof invoke);
    await bootstrap();
    // Bootstrap finished while platform_defaults is still pending.
    expect(useStore.getState().platform).toBeNull();
    expect(listen).toHaveBeenCalledWith("fs-changed", expect.any(Function));
    settle({ ...MACOS_PLATFORM });
    await vi.waitFor(() =>
      expect(useStore.getState().platform?.co_author_trailer).toContain(
        "getcorral.app",
      ),
    );
    // The backend's macOS answer lands for synchronous callers too.
    expect(platformIsMac()).toBe(true);
    setPlatformIsMac(null);
  });

  it("sets needsCustomChrome from the window-chrome check", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        notifications_enabled: true,
        terminal_font_size: 13,
        collapsed_groups: [],
        sidebar_collapsed: false,
        changes_collapsed: false,
        extra_instructions: "",
      }) // get_settings
      .mockResolvedValueOnce({
        cli_link_supported: false,
        co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
        session_output_pull: false,
        is_macos: false,
      }) // platform_defaults
      .mockResolvedValueOnce("/home/alice") // home_dir
      .mockResolvedValueOnce("/tmp/icon.png") // notify_icon
      .mockResolvedValueOnce([]) // list_worktrees
      .mockResolvedValueOnce([]); // list_sessions
    vi.mocked(windowChromeKind).mockResolvedValue("close-only");
    await bootstrap();
    expect(useStore.getState().needsCustomChrome).toBe(true);
    expect(useStore.getState().macosOverlayTitleBar).toBe(false);
  });

  it("splits macOS's overlay title bar from the close-only chrome", async () => {
    vi.mocked(invoke).mockResolvedValue({
      collapsed_groups: [],
      notifications_enabled: true,
    });
    vi.mocked(windowChromeKind).mockResolvedValue("macos");
    await bootstrap();
    expect(useStore.getState().needsCustomChrome).toBe(false);
    expect(useStore.getState().macosOverlayTitleBar).toBe(true);
  });

  // Two calls race, and whichever resolves last wins — a later `null` would
  // flip the macOS insets back off after a good answer.
  it("asks for the chrome kind exactly once", async () => {
    vi.mocked(invoke).mockResolvedValue({
      collapsed_groups: [],
      notifications_enabled: true,
    });
    await bootstrap();
    expect(windowChromeKind).toHaveBeenCalledTimes(1);
  });
});
