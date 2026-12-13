import { invoke } from "@tauri-apps/api/core";
import {
  isPermissionGranted,
  requestPermission,
} from "@tauri-apps/plugin-notification";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../session";
import { useStore } from "../store";
import type { Worktree } from "../types";
import {
  armAlertRearm,
  clearNotificationBadge,
  initNotifications,
  maybeNotifyWaiting,
  notify,
  notifyExit,
  playSound,
  resetAlertLatch,
  resetAllAlertLatches,
  resetAudioContextForTests,
  resetDockBadgeForTests,
} from "./notifications";

/** Every `send_notification` payload the code under test posted, in order. */
const mockedSends = () =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([cmd]) => cmd === "send_notification")
    .map(([, args]) => args);

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
}));

const session = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  id: "corral/hulling",
  project: "corral",
  feature: "hulling",
  running: true,
  exit_code: null,
  killed: false,
  waiting: true,
  last_summary: null,
  ...overrides,
});

const worktree = (overrides: Partial<Worktree> = {}): Worktree => ({
  project: "corral",
  feature: "hulling",
  slug: "corral/hulling",
  branch: "feat/hulling",
  path: "/tmp/hulling",
  status: null,
  has_resumable_session: false,
  note: "",
  ...overrides,
});

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  // Both module-level state and the mock: the badge flag survives between
  // files' tests otherwise, and an assertion here would be riding on the
  // previous test's sends.
  resetDockBadgeForTests();
  // Latches and banner ids outlive the store, so every test must start from
  // "nothing has been said yet" — including any id a later test adds.
  resetAllAlertLatches();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
  vi.mocked(isPermissionGranted).mockReset();
  vi.mocked(requestPermission).mockReset();
});

describe("initNotifications", () => {
  it("requests permission best-effort and stores the notify icon", async () => {
    vi.mocked(isPermissionGranted).mockResolvedValue(false);
    vi.mocked(requestPermission).mockResolvedValue("granted");
    vi.mocked(invoke).mockResolvedValueOnce("/tmp/icon.png");
    await initNotifications();
    expect(requestPermission).toHaveBeenCalled();
    expect(useStore.getState().notifyIcon).toBe("/tmp/icon.png");
  });

  it("doesn't throw if permission APIs reject", async () => {
    vi.mocked(isPermissionGranted).mockRejectedValue(new Error("unsupported"));
    vi.mocked(invoke).mockRejectedValueOnce(new Error("no icon"));
    await expect(initNotifications()).resolves.toBeUndefined();
  });
});

describe("notify", () => {
  it("sends when notifications are enabled", () => {
    vi.mocked(invoke).mockResolvedValue(null);
    useStore.setState((s) => ({
      settings: { ...s.settings, notifications_enabled: true },
    }));
    notify("title", "body");
    expect(invoke).toHaveBeenCalledWith("send_notification", {
      title: "title",
      body: "body",
      icon: null,
      replaceKey: null,
    });
  });

  it("skips the popup, but still badges, when notifications are disabled", () => {
    useStore.setState((s) => ({
      settings: { ...s.settings, notifications_enabled: false },
    }));
    notify("title", "body");
    // The two have separate switches: only the popup is suppressed here.
    expect(invoke).not.toHaveBeenCalledWith(
      "send_notification",
      expect.anything(),
    );
    expect(invoke).toHaveBeenCalledWith("set_dock_badge", { label: "1" });
  });
});

describe("alert collapse", () => {
  it("updates the same banner instead of posting another when the platform can replace", async () => {
    vi.mocked(invoke).mockImplementation(((cmd: string) =>
      cmd === "send_notification"
        ? Promise.resolve("corral-alert-1")
        : Promise.resolve(null)) as never);
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    // The Stop-then-idle pair: both land while you're looking elsewhere.
    maybeNotifyWaiting("corral/hulling");
    // The first banner's id comes back over IPC, so the second alert can
    // only replace it once that round trip has landed.
    await vi.waitFor(() =>
      expect(useStore.getState().alertedWorktrees.size).toBe(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    notifyExit("corral/hulling", "corral", "hulling", 0, false);
    await vi.waitFor(() => expect(mockedSends()).toHaveLength(2));
    const sends = mockedSends();
    expect(sends[sends.length - 1]).toEqual(
      expect.objectContaining({ replaceKey: "corral-alert-1" }),
    );
  });

  it("stays quiet instead of stacking a second banner where replace isn't supported", async () => {
    // macOS returns no id; Linux/DBus would return one here. The second alert
    // must land *after* the first resolved to null — posted synchronously, it
    // would be swallowed by the latch before any promise ran, and this would
    // pass even if the null key fell through to posting again.
    vi.mocked(invoke).mockResolvedValue(null);
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    maybeNotifyWaiting("corral/hulling");
    await vi.waitFor(() =>
      expect(useStore.getState().alertedWorktrees.size).toBe(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    notifyExit("corral/hulling", "corral", "hulling", 0, false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // One banner only. Counted on the notification itself: collapsing an
    // alert still badges the icon, so `invoke` also sees a `set_dock_badge`.
    expect(mockedSends()).toHaveLength(1);
  });

  it("keeps the headline and the worktree name when it rewrites the banner", async () => {
    vi.mocked(invoke).mockImplementation(((cmd: string) =>
      cmd === "send_notification"
        ? Promise.resolve("corral-alert-1")
        : Promise.resolve(null)) as never);
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      worktrees: [worktree({ title: "Fix Login Timeout" })],
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    maybeNotifyWaiting("corral/hulling");
    await vi.waitFor(() => expect(mockedSends()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    notifyExit("corral/hulling", "corral", "hulling", 0, false);
    await vi.waitFor(() => expect(mockedSends()).toHaveLength(2));
    const [first, second] = mockedSends();
    expect(second).toEqual({
      ...first,
      body: expect.stringContaining("Fix Login Timeout"),
      replaceKey: "corral-alert-1",
    });
  });

  it("alerts again after the window is refocused", () => {
    vi.mocked(invoke).mockResolvedValue(null);
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    maybeNotifyWaiting("corral/hulling");
    window.dispatchEvent(new Event("focus"));
    notifyExit("corral/hulling", "corral", "hulling", 0, false);
    expect(mockedSends()).toHaveLength(2);
  });

  it("stays silent for the worktree being watched, but not for another", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    useStore.setState((s) => ({
      sessions: new Map([
        ["corral/hulling", session()],
        [
          "corral/weeding",
          session({ id: "corral/weeding", feature: "weeding" }),
        ],
      ]),
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: "corral/weeding",
    }));
    maybeNotifyWaiting("corral/weeding");
    maybeNotifyWaiting("corral/hulling");
    expect(mockedSends()).toHaveLength(1);
    expect(mockedSends()[0]).toEqual(
      expect.objectContaining({ body: "hulling" }),
    );
  });
});

describe("maybeNotifyWaiting", () => {
  it("notifies once per turn for a backgrounded session", () => {
    vi.mocked(invoke).mockResolvedValue(null);
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    maybeNotifyWaiting("corral/hulling");
    maybeNotifyWaiting("corral/hulling");
    // Counted on the notification itself: the same turn also badges the icon.
    const notifications = vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => cmd === "send_notification");
    expect(notifications).toHaveLength(1);
  });

  it("alerts again for a new turn after the old one was seen", () => {
    vi.mocked(invoke).mockResolvedValue(null);
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    maybeNotifyWaiting("corral/hulling");
    resetAlertLatch(["corral/hulling"]);
    maybeNotifyWaiting("corral/hulling");
    expect(mockedSends()).toHaveLength(2);
  });
});

describe("armAlertRearm", () => {
  // Its own `beforeEach` for fake timers, so it can't sit inside the
  // `maybeNotifyWaiting` block above — the cases after it belong there.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const startWaiting = (waiting: boolean) => {
    vi.mocked(invoke).mockResolvedValue(null);
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session({ waiting })]]),
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    maybeNotifyWaiting("corral/hulling");
  };

  it("re-arms after a working period that lasts", async () => {
    startWaiting(true);
    armAlertRearm("corral/hulling", 5000);
    useStore.setState((s) => {
      const sessions = new Map(s.sessions);
      sessions.set("corral/hulling", { ...session(), waiting: false });
      return { sessions };
    });
    await vi.advanceTimersByTimeAsync(5000);
    maybeNotifyWaiting("corral/hulling");
    expect(mockedSends()).toHaveLength(2);
  });

  it("doesn't re-arm from a Stop that reports working while background work runs", async () => {
    // Claude Code's `Stop` alone reports working, and the idle hook for the
    // same pause lands right after it.
    startWaiting(true);
    armAlertRearm("corral/hulling", 5000);
    await vi.advanceTimersByTimeAsync(5000);
    useStore.setState((s) => {
      const sessions = new Map(s.sessions);
      sessions.set("corral/hulling", { ...session(), waiting: true });
      return { sessions };
    });
    maybeNotifyWaiting("corral/hulling");
    expect(mockedSends()).toHaveLength(1);
  });

  it("cancels the pending re-arm when the session settles back to waiting", async () => {
    startWaiting(true);
    armAlertRearm("corral/hulling", 5000);
    armAlertRearm("corral/hulling", 5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(useStore.getState().alertedWorktrees.size).toBe(1);
  });
});

// Back in `maybeNotifyWaiting`'s group: fake timers are off again here.
describe("maybeNotifyWaiting (cont.)", () => {
  it("doesn't notify for the worktree currently selected and focused", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: "corral/hulling",
    }));
    maybeNotifyWaiting("corral/hulling");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("uses the worktree's renamed title in the body, not the raw feature slug", () => {
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      worktrees: [worktree({ title: "Fix Login Timeout" })],
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    maybeNotifyWaiting("corral/hulling");
    expect(invoke).toHaveBeenCalledWith(
      "send_notification",
      expect.objectContaining({ body: "Fix Login Timeout" }),
    );
  });

  it("falls back to the raw feature slug when the worktree isn't in the store", () => {
    useStore.setState((s) => ({
      sessions: new Map([["corral/hulling", session()]]),
      worktrees: [],
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    maybeNotifyWaiting("corral/hulling");
    expect(invoke).toHaveBeenCalledWith(
      "send_notification",
      expect.objectContaining({ body: "hulling" }),
    );
  });
});

describe("notifyExit", () => {
  it("uses the worktree's renamed title in the body", () => {
    useStore.setState((s) => ({
      worktrees: [worktree({ title: "Fix Login Timeout" })],
      settings: { ...s.settings, notifications_enabled: true },
      selectedId: null,
    }));
    notifyExit("corral/hulling", "corral", "hulling", 0, false);
    expect(invoke).toHaveBeenCalledWith(
      "send_notification",
      expect.objectContaining({ body: "Fix Login Timeout" }),
    );
  });
});

describe("playSound", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    // The module now caches a single AudioContext across calls; reset it so
    // each test's stubbed AudioContext constructor is picked up fresh
    // instead of a previous test's cached instance being reused.
    resetAudioContextForTests();
  });

  it("does nothing when sound is disabled", () => {
    const AudioContextMock = vi.fn();
    vi.stubGlobal("AudioContext", AudioContextMock);
    useStore.setState((s) => ({
      settings: { ...s.settings, sound_enabled: false },
    }));
    playSound();
    expect(AudioContextMock).not.toHaveBeenCalled();
  });

  it("plays two tones when sound is enabled", () => {
    const start = vi.fn();
    const oscillator = {
      frequency: { value: 0 },
      connect: vi.fn(),
      start,
      stop: vi.fn(),
    };
    const gain = {
      connect: vi.fn(),
      gain: {
        setValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
    };
    class AudioContextMock {
      currentTime = 0;
      createOscillator = vi.fn(() => oscillator);
      createGain = vi.fn(() => gain);
      destination = {};
    }
    vi.stubGlobal("AudioContext", AudioContextMock as unknown);
    useStore.setState((s) => ({
      settings: { ...s.settings, sound_enabled: true },
    }));
    playSound();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("doesn't throw if AudioContext is unavailable", () => {
    vi.stubGlobal("AudioContext", undefined);
    useStore.setState((s) => ({
      settings: { ...s.settings, sound_enabled: true },
    }));
    expect(() => playSound()).not.toThrow();
  });
});

describe("the app-icon badge", () => {
  // The badge is only set from the notification path, which is what makes it
  // reliable: no visibility rule involved. `badged` is reset by the file-level
  // hook; this one only pins the focus state.
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  /** Every label sent to `set_dock_badge`, in order. */
  const badges = (): (string | null)[] =>
    vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => cmd === "set_dock_badge")
      .map(([, args]) => (args as { label: string | null }).label);
  const lastBadge = () => badges()[badges().length - 1];

  it("badges when a notification goes out", () => {
    notify("title", "body");
    expect(badges()).toEqual(["1"]);
  });

  it("badges on a session-exit notification too", () => {
    notifyExit("corral/a", "corral", "a", 0, false);
    expect(lastBadge()).toBe("1");
  });

  it("sends exactly one clear for the pending dot", () => {
    // The focus *edge* is covered in `App.test.tsx`, where the window event
    // exists; this only pins the clear's own contract, so don't read it as
    // focus coverage.
    notify("title", "body");
    clearNotificationBadge();
    expect(lastBadge()).toBeNull();
  });

  it("does not depend on a focus or notification id", () => {
    // The regression that made the badge never appear: it must not be
    // suppressed by any visibility rule. Selection is irrelevant too — the
    // clear path no longer takes an id, so selecting anything cannot resolve
    // it on its own.
    useStore.setState({ selectedId: "corral/a" });
    notify("title", "body");
    expect(lastBadge()).toBe("1");
  });

  it("is idempotent: clearing twice sends one clear", () => {
    notify("title", "body");
    clearNotificationBadge();
    clearNotificationBadge();
    expect(badges()).toEqual(["1", null]);
  });

  it("sets the dot again for a later notification", () => {
    notify("title", "body");
    clearNotificationBadge();
    notify("title 2", "body 2");
    expect(badges()).toEqual(["1", null, "1"]);
  });

  it("doesn't badge at all when the app is already focused", () => {
    // You're looking at it; a dot would be a flicker. No set, no clear.
    vi.mocked(document.hasFocus).mockReturnValue(true);
    notify("title", "body");
    expect(badges()).toEqual([]);
  });

  it("clears an earlier notification when a new one arrives while focused", () => {
    notify("title", "body");
    vi.mocked(document.hasFocus).mockReturnValue(true);
    notify("title 2", "body 2");
    // The dot from the first notification must not outlive the second.
    expect(badges()).toEqual(["1", null]);
  });

  it("badges even when the popup is switched off (they're separate settings)", () => {
    useStore.setState((s) => ({
      settings: { ...s.settings, notifications_enabled: false },
    }));
    notify("title", "body");
    expect(lastBadge()).toBe("1");
    // ...but the popup itself is suppressed.
    expect(invoke).not.toHaveBeenCalledWith(
      "send_notification",
      expect.anything(),
    );
  });

  it("does nothing when the badge setting is off", () => {
    useStore.setState((s) => ({
      settings: { ...s.settings, dock_badge_enabled: false },
    }));
    notify("title", "body");
    expect(badges()).toEqual([]);
  });

  it("retires a lit dot once the badge setting is turned off", () => {
    // Unchecking the box is a request for no dot. Waiting for a focus event
    // would leave it lit for the rest of the session, because the only clear
    // path is focus.
    notify("title", "body");
    useStore.setState((s) => ({
      settings: { ...s.settings, dock_badge_enabled: false },
    }));
    notify("title 2", "body 2");
    expect(badges()).toEqual(["1", null]);
  });
});
