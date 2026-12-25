import { fireEvent } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { useStore } from "./store";

const listeners = new Map<string, (event: { payload: unknown }) => void>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((name: string, cb: (event: { payload: unknown }) => void) => {
    listeners.set(name, cb);
    return Promise.resolve(() => {});
  }),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: vi.fn(() => ({
    onDragDropEvent: vi.fn(() => Promise.resolve(() => {})),
  })),
}));

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readImage: vi.fn(),
  readText: vi.fn(),
  writeText: vi.fn(),
}));

const attachSession = vi.fn();
const dumpSessionTerminal = vi.fn();
dumpSessionTerminal.mockResolvedValue("/data/corral/terminal-dump.json");
const writeSession = vi.fn().mockResolvedValue(undefined);
const resizeSession = vi.fn().mockResolvedValue(undefined);
const readSessionOutput = vi.fn();
const setOutputTransport = vi.fn().mockResolvedValue(undefined);
const savePastedImage = vi.fn();
vi.mock("./lib/tauri", () => ({
  invoke: (cmd: string, ...args: unknown[]) => {
    if (cmd === "attach_session") return attachSession(...args);
    if (cmd === "dump_session_terminal") return dumpSessionTerminal(...args);
    if (cmd === "write_session") return writeSession(...args);
    if (cmd === "resize_session") return resizeSession(...args);
    if (cmd === "read_session_output") {
      return readSessionOutput(...args);
    }
    if (cmd === "set_output_transport") return setOutputTransport(...args);
    if (cmd === "save_pasted_image") return savePastedImage(...args);
    return Promise.resolve();
  },
}));

class FakeTerminal {
  static instances: FakeTerminal[] = [];
  constructor() {
    FakeTerminal.instances.push(this);
  }
  write = vi.fn();
  loadAddon = vi.fn();
  open = vi.fn();
  keyHandler: ((e: KeyboardEvent) => boolean) | undefined;
  attachCustomKeyEventHandler = vi.fn(
    (handler: (e: KeyboardEvent) => boolean) => {
      this.keyHandler = handler;
    },
  );
  onData = vi.fn((handler: (data: string) => void) => {
    this.dataHandler = handler;
  });
  dataHandler: ((data: string) => void) | undefined;
  /** Invoke the handler registered with `onData` (what xterm does for keys
   * and terminal replies like focus reports). */
  emitData(data: string) {
    this.dataHandler?.(data);
  }
  dispose = vi.fn();
  reset = vi.fn();
  focus = vi.fn();
  hasSelection = vi.fn(() => false);
  getSelection = vi.fn(() => "");
  paste = vi.fn();
  options: Record<string, unknown> = {};
  rows = 24;
  cols = 80;
  unicode = { activeVersion: "6" };
  getCellText: string[][] = [];
  isWrapped: boolean[] = [];
  buffer = {
    active: {
      viewportY: 0,
      baseY: 0,
      getLine: (y: number) => {
        if (y >= this.getCellText.length) return undefined;
        const row = this.getCellText[y];
        return {
          isWrapped: this.isWrapped[y] ?? false,
          getCell: (x: number) => {
            const chars = row[x] ?? "";
            return { getChars: () => chars, getWidth: () => 1 };
          },
        };
      },
      getNullCell: () => ({}),
    },
  };
}
vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss = vi.fn();
    dispose = vi.fn();
  },
}));

// Managers constructed before `platform_defaults` lands subscribe to the
// store and switch transports when it arrives; to keep that fire from
// leaking across tests, the platform facts start out known (event transport)
// and the pull-transport tests set `useStore.setState({ platform })` while no
// earlier manager is alive.
useStore.setState({
  platform: {
    cli_link_supported: false,
    co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
    session_output_pull: false,
    is_macos: false,
  },
});
const { SessionManager } = await import("./session");
const { setPlatformIsMac } = await import("./lib/window-chrome");
const { readImage, readText, writeText } = await import(
  "@tauri-apps/plugin-clipboard-manager"
);

function keyEvent(
  key: string,
  modifiers: Partial<
    Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey">
  > = {},
): KeyboardEvent {
  return {
    type: "keydown",
    key,
    ctrlKey: true,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    ...modifiers,
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent;
}

/** Record the backend's macOS answer (what `platform_defaults.is_macos` sets
 * in production) and register cleanup to reset it after the test. */
function setMacPlatform(): void {
  setPlatformIsMac(true);
  onTestFinished(() => setPlatformIsMac(null));
}

/** `term.write` takes a string (synthesized markers) or bytes; tests that
 * inspect what was written need both. */
function textOf(arg: unknown): string {
  return typeof arg === "string"
    ? arg
    : new TextDecoder().decode(arg as Uint8Array);
}

function fire(name: string, payload: unknown) {
  listeners.get(name)?.({ payload });
}

describe("SessionManager dispose", () => {
  let container: HTMLDivElement;
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    resizeSession.mockClear();
    useStore.setState({ sessionMgr: null });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("disposes every terminal and clears the store's sessionMgr slot", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    useStore.setState({ sessionMgr: mgr });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    expect(mgr.has("corral/hulling")).toBe(true);

    mgr.dispose();

    expect(term.dispose).toHaveBeenCalled();
    expect(mgr.has("corral/hulling")).toBe(false);
    expect(container.children.length).toBe(0);
    expect(useStore.getState().sessionMgr).toBeNull();
    // A second dispose is a no-op (doesn't throw or re-run teardown).
    expect(() => mgr.dispose()).not.toThrow();
  });

  it("refuses to create or attach terminals once disposed", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    mgr.dispose();
    attachSession.mockClear();

    await mgr.show("corral/hulling");

    expect(attachSession).not.toHaveBeenCalled();
    expect(mgr.has("corral/hulling")).toBe(false);
    expect(container.children.length).toBe(0);
  });

  it("does not start a pull loop for trackSession() after dispose", async () => {
    useStore.setState({
      platform: {
        cli_link_supported: false,
        is_macos: false,
        co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
        session_output_pull: true,
      },
    });
    readSessionOutput.mockReset();
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 0,
      contiguous: true,
      data: "",
    });
    try {
      const mgr = new SessionManager({ container, fontSize: 13 });
      mgr.dispose();

      mgr.trackSession("corral/hulling", 1);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(readSessionOutput).not.toHaveBeenCalled();
    } finally {
      useStore.setState({
        platform: {
          cli_link_supported: false,
          is_macos: false,
          co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
          session_output_pull: false,
        },
      });
    }
  });

  it("closes and wakes a pull loop parked in waitPull after it left the map", async () => {
    useStore.setState({
      platform: {
        cli_link_supported: false,
        is_macos: false,
        co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
        session_output_pull: true,
      },
    });
    attachSession.mockReset();
    let releaseAttach: (() => void) | undefined;
    attachSession
      .mockResolvedValueOnce({
        info: { session_seq: 1 },
        buffer: [],
        total_output: 0,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseAttach = () =>
              resolve({
                info: { session_seq: 2 },
                buffer: [],
                total_output: 0,
              });
          }),
      );
    readSessionOutput.mockReset();
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 0,
      contiguous: true,
      data: "",
    });
    try {
      const mgr = new SessionManager({ container, fontSize: 13 });
      await mgr.show("corral/hulling");
      await new Promise((r) => setTimeout(r, 10));
      // A re-attach on the shown terminal parks the loop in waitPull (no
      // timer; only `state.wake()` ends it).
      mgr.trackSession("corral/hulling", 2);
      await new Promise((r) => setTimeout(r, 0));
      const self = mgr as unknown as {
        pullLoops: Map<
          string,
          { closed: boolean; sleeping: boolean; wake?: () => void }
        >;
        allPullLoops: Set<{ closed: boolean }>;
      };
      const state = self.pullLoops.get("corral/hulling");
      expect(state?.sleeping).toBe(true);
      // Simulate the gone-session `stopPullLoop` race: the loop is gone from
      // `pullLoops` but still parked in waitPull.
      self.pullLoops.clear();
      readSessionOutput.mockClear();

      mgr.dispose();
      expect(state?.closed).toBe(true);
      releaseAttach?.();
      await new Promise((r) => setTimeout(r, 10));
      expect(self.allPullLoops.size).toBe(0);
    } finally {
      useStore.setState({
        platform: {
          cli_link_supported: false,
          is_macos: false,
          co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
          session_output_pull: false,
        },
      });
    }
  });

  it("removes a normally-stopped loop from allPullLoops", async () => {
    useStore.setState({
      platform: {
        cli_link_supported: false,
        is_macos: false,
        co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
        session_output_pull: true,
      },
    });
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    readSessionOutput.mockReset();
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 0,
      contiguous: true,
      data: "",
    });
    try {
      const mgr = new SessionManager({ container, fontSize: 13 });
      mgr.trackSession("corral/hulling", 1);
      await new Promise((r) => setTimeout(r, 10));
      const self = mgr as unknown as {
        allPullLoops: Set<{ closed: boolean }>;
      };
      expect(self.allPullLoops.size).toBe(1);

      // `closeTerminal` stops the session's loop via `stopPullLoop`.
      mgr.closeTerminal("corral/hulling");
      expect(self.allPullLoops.size).toBe(0);
    } finally {
      useStore.setState({
        platform: {
          cli_link_supported: false,
          is_macos: false,
          co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
          session_output_pull: false,
        },
      });
    }
  });

  it("stopAllPullLoops closes and wakes loops parked off the map, so dispose() is clean", async () => {
    useStore.setState({
      platform: {
        cli_link_supported: false,
        is_macos: false,
        co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
        session_output_pull: true,
      },
    });
    attachSession.mockReset();
    let releaseAttach: (() => void) | undefined;
    attachSession
      .mockResolvedValueOnce({
        info: { session_seq: 1 },
        buffer: [],
        total_output: 0,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseAttach = () =>
              resolve({
                info: { session_seq: 2 },
                buffer: [],
                total_output: 0,
              });
          }),
      );
    readSessionOutput.mockReset();
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 0,
      contiguous: true,
      data: "",
    });
    try {
      const mgr = new SessionManager({ container, fontSize: 13 });
      await mgr.show("corral/hulling");
      await new Promise((r) => setTimeout(r, 10));
      mgr.trackSession("corral/hulling", 2);
      await new Promise((r) => setTimeout(r, 0));
      const self = mgr as unknown as {
        pullLoops: Map<string, { closed: boolean; sleeping: boolean }>;
        allPullLoops: Set<{ closed: boolean }>;
      };
      const state = self.pullLoops.get("corral/hulling");
      expect(state?.sleeping).toBe(true);
      // Off-map while parked: only `allPullLoops` still knows the loop.
      self.pullLoops.clear();

      mgr.stopAllPullLoops();
      expect(state?.closed).toBe(true);
      expect(self.allPullLoops.size).toBe(0);

      releaseAttach?.();
      mgr.dispose();
      readSessionOutput.mockClear();
      await new Promise((r) => setTimeout(r, 10));
      expect(readSessionOutput).not.toHaveBeenCalled();
    } finally {
      useStore.setState({
        platform: {
          cli_link_supported: false,
          is_macos: false,
          co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
          session_output_pull: false,
        },
      });
    }
  });

  it("ignores a session event delivered after dispose()", async () => {
    const onExit = vi.fn();
    const onOutput = vi.fn();
    const mgr = new SessionManager({
      container,
      fontSize: 13,
      onExit,
      onOutput,
    });
    mgr.dispose();

    // The listener is still registered in the test's map (the unlisten is a
    // promise); a late event must not reach the torn-down manager.
    fire("session-exit", {
      id: "corral/hulling",
      code: 1,
      killed: false,
    });
    fire("session-output", { id: "corral/hulling", data: "" });

    expect(onExit).not.toHaveBeenCalled();
    expect(onOutput).not.toHaveBeenCalled();
  });

  it("leaves a newer manager in sessionMgr alone", async () => {
    const old = new SessionManager({ container, fontSize: 13 });
    const newer = new SessionManager({ container, fontSize: 13 });
    useStore.setState({ sessionMgr: newer });

    old.dispose();

    expect(useStore.getState().sessionMgr).toBe(newer);
    newer.dispose();
  });

  it("calls every unlisten handle and disconnects the ResizeObserver", async () => {
    const { listen } = await import("@tauri-apps/api/event");
    const original = vi.mocked(listen).getMockImplementation();
    const unlistens = [vi.fn(), vi.fn(), vi.fn()];
    let next = 0;
    vi.mocked(listen).mockImplementation((name, cb) => {
      listeners.set(name, cb as (event: { payload: unknown }) => void);
      const unlisten = unlistens[next] ?? vi.fn();
      next += 1;
      return Promise.resolve(unlisten);
    });
    let disconnected = false;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected = true;
      }
    } as unknown as typeof ResizeObserver;

    try {
      const mgr = new SessionManager({ container, fontSize: 13 });
      await Promise.resolve();
      await Promise.resolve();

      mgr.dispose();

      for (const u of unlistens) expect(u).toHaveBeenCalled();
      expect(disconnected).toBe(true);
    } finally {
      if (original) vi.mocked(listen).mockImplementation(original);
    }
  });

  it("ignores a late listen handle that resolves after dispose()", async () => {
    const { listen } = await import("@tauri-apps/api/event");
    const original = vi.mocked(listen).getMockImplementation();
    const resolvers: Array<(fn: () => void) => void> = [];
    vi.mocked(listen).mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    try {
      const mgr = new SessionManager({ container, fontSize: 13 });
      const lateUnlistens = [vi.fn(), vi.fn(), vi.fn()];
      mgr.dispose();
      for (const [i, resolve] of resolvers.entries()) {
        resolve(lateUnlistens[i]);
      }
      await Promise.resolve();
      await Promise.resolve();

      for (const u of lateUnlistens) expect(u).toHaveBeenCalled();
    } finally {
      if (original) vi.mocked(listen).mockImplementation(original);
    }
  });
});

describe("SessionManager restart overlay", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    resizeSession.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("shows a Restart button on a non-deliberate exit and calls onRestart when clicked", async () => {
    const onRestart = vi.fn();
    const mgr = new SessionManager({ container, fontSize: 13, onRestart });
    await mgr.show("corral/hulling");

    fire("session-exit", { id: "corral/hulling", code: 1, killed: false });

    const btn = container.querySelector("button.restart-overlay");
    expect(btn).not.toBeNull();

    fireEvent.click(btn as HTMLButtonElement);
    expect(onRestart).toHaveBeenCalledWith("corral/hulling");
    expect(container.querySelector("button.restart-overlay")).toBeNull();
  });

  it("does not show a Restart button on a deliberate stop", async () => {
    const onRestart = vi.fn();
    const mgr = new SessionManager({ container, fontSize: 13, onRestart });
    await mgr.show("corral/hulling");

    fire("session-exit", { id: "corral/hulling", code: null, killed: true });

    expect(container.querySelector("button.restart-overlay")).toBeNull();
    expect(onRestart).not.toHaveBeenCalled();
  });

  it("uses a harness-neutral terminal exit message", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];

    fire("session-exit", { id: "corral/hulling", code: 130, killed: false });

    expect(term?.write).toHaveBeenCalledWith(
      "\r\n\x1b[90m[agent exited (130)]\x1b[0m\r\n",
    );
  });

  it("stops the cursor blinking once the session ends, restoring it on new output", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    term.options.cursorBlink = true;

    fire("session-exit", { id: "corral/hulling", code: 0, killed: false });
    expect(term.options.cursorBlink).toBe(false);
    expect(term.options.cursorInactiveStyle).toBe("none");
    // The runtime DECSCUSR override the agent's TUI set must be cleared too,
    // or xterm keeps blinking regardless of `options.cursorBlink`.
    expect(term.write).toHaveBeenCalledWith("\x1b[0 q");

    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    expect(term.options.cursorBlink).toBe(true);
    expect(term.options.cursorInactiveStyle).toBe("outline");
  });

  it("clears a stale Restart button once new output arrives", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");

    fire("session-exit", { id: "corral/hulling", code: 0, killed: false });
    expect(container.querySelector("button.restart-overlay")).not.toBeNull();

    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    expect(container.querySelector("button.restart-overlay")).toBeNull();
  });

  it("replaces a stale Restart button on a second non-deliberate exit", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");

    fire("session-exit", { id: "corral/hulling", code: 1, killed: false });
    const first = container.querySelector("button.restart-overlay");
    expect(first).not.toBeNull();

    fire("session-exit", { id: "corral/hulling", code: 1, killed: false });
    expect(container.querySelectorAll("button.restart-overlay")).toHaveLength(
      1,
    );
  });

  it("auto-falls back to a fresh session instead of showing Restart when resume failed", async () => {
    const onRestart = vi.fn();
    const onResumeFailed = vi.fn();
    const mgr = new SessionManager({
      container,
      fontSize: 13,
      onRestart,
      onResumeFailed,
    });
    await mgr.show("corral/hulling");

    fire("session-exit", {
      id: "corral/hulling",
      code: 1,
      killed: false,
      resume_failed: true,
    });

    expect(container.querySelector("button.restart-overlay")).toBeNull();
    expect(onResumeFailed).toHaveBeenCalledWith("corral/hulling");
    expect(onRestart).not.toHaveBeenCalled();
  });

  it("calls onExit before onResumeFailed, so a restart callback never reads stale running state", async () => {
    const order: string[] = [];
    const mgr = new SessionManager({
      container,
      fontSize: 13,
      onExit: () => order.push("onExit"),
      onResumeFailed: () => order.push("onResumeFailed"),
    });
    await mgr.show("corral/hulling");

    fire("session-exit", {
      id: "corral/hulling",
      code: 1,
      killed: false,
      resume_failed: true,
    });

    expect(order).toEqual(["onExit", "onResumeFailed"]);
  });
});

describe("SessionManager resize reannounce", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    resizeSession.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("re-sends the terminal size once real output arrives for the visible session", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    resizeSession.mockClear();

    fire("session-output", { id: "corral/hulling", data: "YQ==" });

    expect(resizeSession).toHaveBeenCalledWith({
      id: "corral/hulling",
      rows: 24,
      cols: 80,
    });
  });

  it("only re-sends the size once per session, even across multiple output events", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    resizeSession.mockClear();

    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    fire("session-output", { id: "corral/hulling", data: "Yg==" });

    expect(resizeSession).toHaveBeenCalledTimes(1);
  });

  it("re-sends the size again after resetSizeCache, for a fresh PTY on the same worktree", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    expect(resizeSession).toHaveBeenCalledTimes(1);

    // A second start_session for the same worktree spawns a brand-new PTY
    // (back to the hardcoded default) — without resetting the cache, the
    // dedup in fitActive/reannounce would wrongly assume nothing changed.
    resizeSession.mockClear();
    mgr.resetSizeCache("corral/hulling");
    fire("session-output", { id: "corral/hulling", data: "Yg==" });

    expect(resizeSession).toHaveBeenCalledWith({
      id: "corral/hulling",
      rows: 24,
      cols: 80,
    });
  });

  it("resetSizeCache is a no-op for an id with no terminal entry", () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    expect(() => mgr.resetSizeCache("corral/no-such-session")).not.toThrow();
  });

  it("does not re-send the size for a backgrounded session's output", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    resizeSession.mockClear();

    fire("session-output", { id: "corral/hulling", data: "YQ==" });

    expect(resizeSession).not.toHaveBeenCalled();
  });
});

describe("SessionManager refit on container resize", () => {
  let container: HTMLDivElement;
  const originalResizeObserver = globalThis.ResizeObserver;

  /** Install a ResizeObserver stub that captures the callback so a test can
   * simulate the container's box changing (jsdom never lays out, so the real
   * observer never fires). */
  function captureResizeObserver(): () => void {
    let trigger: (() => void) | undefined;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        trigger = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    return () => trigger?.();
  }

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    resizeSession.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("refits the visible terminal when the container's box changes", async () => {
    const triggerResize = captureResizeObserver();
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    resizeSession.mockClear();

    // jsdom reports 0×0, so fake a real box (e.g. the sidebar just collapsed).
    Object.defineProperty(container, "clientWidth", {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(container, "clientHeight", {
      value: 600,
      configurable: true,
    });
    triggerResize();

    expect(resizeSession).toHaveBeenCalledWith({
      id: "corral/hulling",
      rows: 24,
      cols: 80,
    });
  });

  it("does not shrink the PTY while the pane is hidden", async () => {
    const triggerResize = captureResizeObserver();
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    resizeSession.mockClear();

    // clientWidth/clientHeight remain 0 — the display:none case.
    triggerResize();

    expect(resizeSession).not.toHaveBeenCalled();
  });
});

describe("SessionManager copy/paste key handling", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    FakeTerminal.instances.length = 0;
    vi.mocked(readText).mockReset().mockResolvedValue("");
    vi.mocked(readImage).mockReset().mockRejectedValue(new Error("none"));
    vi.mocked(writeText).mockReset().mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("prevents the native paste event so xterm's own textarea listener can't double-insert", async () => {
    vi.mocked(readText).mockResolvedValue("pasted text");
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    const event = keyEvent("v");
    term.keyHandler?.(event);
    await vi.waitFor(() =>
      expect(term.paste).toHaveBeenCalledWith("pasted text"),
    );

    expect(event.preventDefault).toHaveBeenCalled();
    expect(term.paste).toHaveBeenCalledTimes(1);
  });

  it("falls back to reading a clipboard image when readText rejects (image-only clipboard)", async () => {
    vi.mocked(readText).mockRejectedValue(new Error("no text on clipboard"));
    vi.mocked(readImage).mockRejectedValue(new Error("no image on clipboard"));
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    term.keyHandler?.(keyEvent("v"));
    await vi.waitFor(() => expect(readImage).toHaveBeenCalled());

    expect(term.paste).not.toHaveBeenCalled();
  });

  /** Make the clipboard hold an image with no text, and stub the canvas
   * encoding `rgbaToPng` uses (jsdom has no canvas implementation). */
  function stubClipboardImage(): void {
    vi.mocked(readText).mockRejectedValue(new Error("no text on clipboard"));
    vi.mocked(readImage).mockResolvedValue({
      rgba: async () => new Uint8Array(4),
      size: async () => ({ width: 1, height: 1 }),
    } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      putImageData: vi.fn(),
    } as never);
    // jsdom doesn't define `ImageData`; the encoder only needs a value it
    // hands straight to `putImageData` (stubbed above).
    vi.stubGlobal("ImageData", class {});
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      (cb: BlobCallback) => {
        cb(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));
      },
    );
    savePastedImage.mockReset().mockResolvedValue("/tmp/corral-paste-1.png");
  }

  /** `toBlob`/`getContext` spies are restored after every test so the next
   * image test starts clean. */
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("saves a clipboard image to a temp file and pastes its quoted path (Ctrl+V)", async () => {
    stubClipboardImage();
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    term.keyHandler?.(keyEvent("v"));
    await vi.waitFor(() =>
      expect(term.paste).toHaveBeenCalledWith('"/tmp/corral-paste-1.png" '),
    );
    expect(savePastedImage).toHaveBeenCalledWith({
      bytes: expect.any(Array),
    });
  });

  it("pastes text with ⌘V on macOS", async () => {
    setMacPlatform();
    vi.mocked(readText).mockResolvedValue("from cmd-v");
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    const event = keyEvent("v", { ctrlKey: false, metaKey: true });
    term.keyHandler?.(event);
    await vi.waitFor(() =>
      expect(term.paste).toHaveBeenCalledWith("from cmd-v"),
    );
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it("on macOS, ⌘V falls back to a clipboard image like Ctrl+V", async () => {
    setMacPlatform();
    stubClipboardImage();
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    term.keyHandler?.(keyEvent("v", { ctrlKey: false, metaKey: true }));
    await vi.waitFor(() =>
      expect(term.paste).toHaveBeenCalledWith('"/tmp/corral-paste-1.png" '),
    );
  });

  it("on macOS, Ctrl+V still pastes text and images", async () => {
    setMacPlatform();
    vi.mocked(readText).mockResolvedValue("from ctrl-v");
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    term.keyHandler?.(keyEvent("v"));
    await vi.waitFor(() =>
      expect(term.paste).toHaveBeenCalledWith("from ctrl-v"),
    );
  });

  it("on macOS, Ctrl+V still falls back to a clipboard image", async () => {
    setMacPlatform();
    stubClipboardImage();
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    term.keyHandler?.(keyEvent("v"));
    await vi.waitFor(() =>
      expect(term.paste).toHaveBeenCalledWith('"/tmp/corral-paste-1.png" '),
    );
  });

  it("on macOS, ⌘C with a selection is left to the platform (no writeText)", async () => {
    setMacPlatform();
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];
    term.hasSelection.mockReturnValue(true);
    term.getSelection.mockReturnValue("selected text");

    const event = keyEvent("c", { ctrlKey: false, metaKey: true });
    expect(term.keyHandler?.(event)).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("on non-macOS, ⌘V is left to the platform", async () => {
    setPlatformIsMac(false);
    onTestFinished(() => setPlatformIsMac(null));
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    const event = keyEvent("v", { ctrlKey: false, metaKey: true });
    expect(term.keyHandler?.(event)).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(readText).not.toHaveBeenCalled();
  });

  it("on macOS, Ctrl+⌘V is left to the platform's native paste", async () => {
    setMacPlatform();
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    const event = keyEvent("v", { ctrlKey: true, metaKey: true });
    expect(term.keyHandler?.(event)).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(readText).not.toHaveBeenCalled();
  });

  it("prevents the native copy event when a selection is copied", async () => {
    vi.mocked(writeText).mockResolvedValue(undefined);
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];
    term.hasSelection.mockReturnValue(true);
    term.getSelection.mockReturnValue("selected text");

    const event = keyEvent("c");
    term.keyHandler?.(event);
    await vi.waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("selected text"),
    );

    expect(event.preventDefault).toHaveBeenCalled();
  });

  it("does not paste into the terminal if disposed while the clipboard read is pending", async () => {
    let resolveText: ((text: string) => void) | undefined;
    vi.mocked(readText).mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveText = resolve;
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    term.keyHandler?.(keyEvent("v"));
    mgr.dispose();
    resolveText?.("late text");
    await new Promise((r) => setTimeout(r, 0));

    expect(term.paste).not.toHaveBeenCalled();
  });
});

describe("SessionManager Shift+Enter newline", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    writeSession.mockClear();
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  const enter = (opts: Partial<KeyboardEvent> = {}) =>
    ({
      type: "keydown",
      key: "Enter",
      code: "Enter",
      shiftKey: true,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      preventDefault: vi.fn(),
      ...opts,
    }) as unknown as KeyboardEvent;

  it("sends the same byte as Ctrl+J instead of a carriage return", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    const event = enter();
    const handled = term.keyHandler?.(event);

    expect(handled).toBe(false);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(writeSession).toHaveBeenCalledWith({
      id: "corral/hulling",
      data: "\n",
    });
  });

  it("reports input through the same onInput hook as typed keystrokes", async () => {
    const onInput = vi.fn();
    const mgr = new SessionManager({ container, fontSize: 13, onInput });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    term.keyHandler?.(enter());

    expect(onInput).toHaveBeenCalledWith("corral/hulling");
  });

  it("leaves plain Enter, Ctrl+Shift+Enter and the keypad alone", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    for (const event of [
      enter({ shiftKey: false }),
      enter({ ctrlKey: true }),
      enter({ code: "NumpadEnter" }),
    ]) {
      expect(term.keyHandler?.(event)).toBe(true);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(writeSession).not.toHaveBeenCalled();
  });
});

describe("SessionManager prompt submission", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    writeSession.mockReset();
    writeSession.mockResolvedValue(undefined);
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("submits reliably to a specific session, echoing into that terminal only", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    const hulling = FakeTerminal.instances[0];
    const milking = FakeTerminal.instances[1];

    expect(await mgr.submitTo("corral/hulling", "prepare the PR")).toBe(true);

    // Echo the injected prompt into the intended terminal (so it's visible
    // in raw mode), not the currently-active `milking` terminal.
    expect(hulling.paste).toHaveBeenCalledWith("prepare the PR");
    expect(milking.paste).not.toHaveBeenCalled();
    // The paste echoes + sends the text; only the Enter keystroke is written
    // directly (and awaited, so a dead session still reports failure).
    expect(writeSession).not.toHaveBeenCalledWith({
      id: "corral/hulling",
      data: "prepare the PR",
    });
    expect(writeSession).toHaveBeenCalledWith({
      id: "corral/hulling",
      data: "\r",
    });
  });

  it("reports a backend submission failure", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    writeSession.mockRejectedValueOnce(new Error("session exited"));

    expect(await mgr.submitTo("corral/hulling", "prepare the PR")).toBe(false);
  });
});

describe("SessionManager scaffold prefill", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    writeSession.mockReset();
    writeSession.mockResolvedValue(undefined);
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("pastes a queued prefill on first output without submitting it", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    mgr.prefillWhenReady("corral/hulling", "scaffold a notes app");
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];
    expect(term.paste).not.toHaveBeenCalled();

    fire("session-output", {
      id: "corral/hulling",
      data: btoa("hello"),
    });

    expect(term.paste).toHaveBeenCalledWith("scaffold a notes app");
    // Prefill only seeds the input — the user presses Enter themselves.
    expect(writeSession).not.toHaveBeenCalledWith({
      id: "corral/hulling",
      data: "\r",
    });

    // Only the first output chunk flushes it; later output must not re-paste.
    fire("session-output", { id: "corral/hulling", data: btoa("more") });
    expect(term.paste).toHaveBeenCalledTimes(1);
  });

  it("drops a queued prefill when the session exits before it flushes", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    mgr.prefillWhenReady("corral/hulling", "scaffold a notes app");
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    fire("session-exit", { id: "corral/hulling", code: 0, killed: false });
    fire("session-output", { id: "corral/hulling", data: btoa("hello") });

    expect(term.paste).not.toHaveBeenCalled();
  });

  it("flushes immediately when the terminal already attached before the prefill", async () => {
    // The real startup race: `createWorktree` fire-and-forgets `startAgent`,
    // so the terminal (and attach_session's one-shot flush) can complete
    // before the caller queues the brief. If the agent's banner was in the
    // attach buffer, no further output may ever arrive to flush it.
    attachSession.mockResolvedValueOnce({ info: {}, buffer: [104, 105] });
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    mgr.prefillWhenReady("corral/hulling", "scaffold a notes app");

    expect(term.paste).toHaveBeenCalledWith("scaffold a notes app");
  });

  it("does not flush a prefill on an empty attach buffer, but does on the session's first output", async () => {
    // An empty scrollback says nothing about the child being ready to read
    // input, so an empty attach must not paste; the first output event flushes
    // it (the listener's `flushPrefill`), same as before the attach changes.
    attachSession.mockResolvedValueOnce({ info: {}, buffer: [] });
    const mgr = new SessionManager({ container, fontSize: 13 });
    mgr.prefillWhenReady("corral/hulling", "scaffold a notes app");
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];
    expect(term.paste).not.toHaveBeenCalled();

    fire("session-output", { id: "corral/hulling", data: btoa("hello") });
    expect(term.paste).toHaveBeenCalledWith("scaffold a notes app");
  });

  it("flushes a prefill on output that arrived while the attach was in flight", async () => {
    // Output parked during the attach is written right after the (empty)
    // scrollback; that output proves the child is live, so the prefill goes.
    let release: () => void = () => {};
    attachSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ info: {}, buffer: [] });
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });
    mgr.prefillWhenReady("corral/hulling", "scaffold a notes app");
    const showing = mgr.show("corral/hulling");
    fire("session-output", { id: "corral/hulling", data: btoa("hi") });
    release();
    await showing;
    const term = FakeTerminal.instances[0];
    expect(term.paste).toHaveBeenCalledWith("scaffold a notes app");
  });
});

describe("SessionManager opencode2 update hint", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    useStore.setState({ toasts: [] });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    useStore.setState({
      settings: {
        ...useStore.getState().settings,
        harness: "claude",
      },
    });
  });

  const KNOWN_ERROR_B64 =
    "SW52YWxpZCBvcGVuY29kZS9vcGVuYWktY29tcGF0aWJsZS1jaGF0IHN0cmVhbSBldmVudA==";

  it("surfaces an update hint once when an opencode2 session emits a known error", async () => {
    useStore.setState({
      settings: { ...useStore.getState().settings, harness: "opencode2" },
    });
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");

    fire("session-output", {
      id: "corral/hulling",
      data: KNOWN_ERROR_B64,
    });

    expect(
      useStore
        .getState()
        .toasts.some((t) => t.detail?.includes("Updating OpenCode v2")),
    ).toBe(true);
  });

  it("does not hint for a non-opencode2 harness", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");

    fire("session-output", {
      id: "corral/hulling",
      data: KNOWN_ERROR_B64,
    });

    expect(useStore.getState().toasts).toHaveLength(0);
  });

  it("re-arms the hint after a worktree id is disposed and re-created", async () => {
    useStore.setState({
      settings: { ...useStore.getState().settings, harness: "opencode2" },
    });
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    fire("session-output", { id: "corral/hulling", data: KNOWN_ERROR_B64 });
    const hintToasts = () =>
      useStore
        .getState()
        .toasts.filter((t) => t.detail?.includes("Updating OpenCode v2"));
    expect(hintToasts()).toHaveLength(1);

    // Removing and re-creating the same <project>/<feature> reuses the id, so
    // dispose must drop the "already hinted" mark or the hint never fires again.
    mgr.closeTerminal("corral/hulling");
    await mgr.show("corral/hulling");
    fire("session-output", { id: "corral/hulling", data: KNOWN_ERROR_B64 });

    // Fired again, so counted on the same toast rather than stacked.
    expect(hintToasts()).toEqual([expect.objectContaining({ count: 2 })]);
  });
});

describe("SessionManager focus", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    resizeSession.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("focuses the terminal when nothing else is being typed into", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    await vi.waitFor(() => expect(term?.focus).toHaveBeenCalled());
  });

  it("does not steal focus from a text field", async () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();

    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];

    // Give the requestAnimationFrame callback time to run, then assert it
    // stayed hands-off.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(term?.focus).not.toHaveBeenCalled();

    input.remove();
  });

  it("still moves focus to the new terminal when the previous one had it", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");

    // xterm focuses its own hidden textarea inside the terminal container;
    // that must not read as a foreign text field, or switching worktrees
    // would leave keystrokes going to the old (now hidden) session.
    const xtermFocus = document.createElement("textarea");
    container.appendChild(xtermFocus);
    xtermFocus.focus();

    await mgr.show("corral/milking");
    const next = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    // Focus must move synchronously, before any animation frame: the old pane
    // loses focus (blur → focus report into its TUI) only once the new one
    // takes it, and keystrokes in the meantime would go to the old agent.
    expect(next?.focus).toHaveBeenCalled();
    xtermFocus.remove();
  });
});

describe("SessionManager focus reports", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    writeSession.mockClear();
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("drops focus reports from a hidden pane, but forwards a visible pane's", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const hulling = FakeTerminal.instances[0];
    await mgr.show("corral/milking");
    const milking = FakeTerminal.instances[1];
    writeSession.mockClear();

    // Switching away makes the old textarea blur, and xterm's DECSET 1004
    // handler emits ESC[O through onData. It must not reach the hidden
    // agent's stdin.
    hulling.emitData("\x1b[O");
    expect(writeSession).not.toHaveBeenCalled();

    // The visible pane's focus report still passes through.
    milking.emitData("\x1b[I");
    expect(writeSession).toHaveBeenCalledWith({
      id: "corral/milking",
      data: "\x1b[I",
    });
  });

  it("forwards ordinary input from the visible pane", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const hulling = FakeTerminal.instances[0];
    writeSession.mockClear();

    hulling.emitData("a");
    expect(writeSession).toHaveBeenCalledWith({
      id: "corral/hulling",
      data: "a",
    });
  });
});

describe("SessionManager show() races", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    resizeSession.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  /** Attach calls resolve only when the test says so, so overlapping `show()`
   * calls can be interleaved deterministically. Resolvers are pushed in call
   * order, i.e. the order the terminals were requested. */
  function deferredAttach(): Array<() => void> {
    const resolvers: Array<() => void> = [];
    attachSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ info: {}, buffer: [] }));
        }),
    );
    return resolvers;
  }

  function panes(): HTMLElement[] {
    return Array.from(container.querySelectorAll<HTMLElement>(".term-pane"));
  }

  it("leaves the newest requested terminal visible when the older attach resolves last", async () => {
    const resolvers = deferredAttach();
    const mgr = new SessionManager({ container, fontSize: 13 });

    const first = mgr.show("corral/first");
    const second = mgr.show("corral/second");
    // The classic race: the *first* request's attach is the slow one. Before
    // the fix `activeId` was assigned after the awaited create, so whichever
    // pane resolved last stayed on screen regardless of selection.
    resolvers[1]?.();
    resolvers[0]?.();
    await Promise.all([first, second]);

    expect(panes()[0]).toHaveClass("hidden");
    expect(panes()[1]).not.toHaveClass("hidden");
  });

  it("respects a hideAll() that lands while show() is still attaching", async () => {
    const resolvers = deferredAttach();
    const mgr = new SessionManager({ container, fontSize: 13 });

    const showing = mgr.show("corral/first");
    mgr.hideAll();
    resolvers[0]?.();
    await showing;

    expect(panes()[0]).toHaveClass("hidden");
  });

  it("doesn't create a second terminal when show() repeats during the attach", async () => {
    // Pins the invariant the race fix relies on: `createTerminal` registers
    // its entry synchronously, before awaiting `attach_session`, so a repeat
    // `show()` for the same id finds it instead of building a twin pane.
    const resolvers = deferredAttach();
    const mgr = new SessionManager({ container, fontSize: 13 });

    const first = mgr.show("corral/first");
    const second = mgr.show("corral/first");
    resolvers[0]?.();
    await Promise.all([first, second]);

    expect(panes()).toHaveLength(1);
    expect(panes()[0]).not.toHaveClass("hidden");
  });

  it("keeps the newest terminal visible when a cached entry's show() follows an older, still-attaching one", async () => {
    // `b` is new, so its first `show()` awaits its attach like `a`'s. Once
    // both are cached, re-showing `b` awaits nothing — and `a`'s slow attach
    // resolving afterwards must not re-reveal `a`: the post-await checkpoint
    // has to notice it's no longer the active id.
    const resolvers = deferredAttach();
    const mgr = new SessionManager({ container, fontSize: 13 });

    const first = mgr.show("corral/first");
    let secondSettled = false;
    void mgr.show("corral/second").then(() => {
      secondSettled = true;
    });
    resolvers[1]?.();
    await vi.waitFor(() => expect(secondSettled).toBe(true));
    // `b` is cached now, so this returns without awaiting any attach.
    void mgr.show("corral/second");
    resolvers[0]?.();
    await first;

    expect(panes()[0]).toHaveClass("hidden");
    expect(panes()[1]).not.toHaveClass("hidden");
  });
});

describe("SessionManager terminal output", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    resizeSession.mockClear();
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  /** The FakeTerminal a session's pane rendered into, by creation order. */
  function termOf(i: number): FakeTerminal {
    const t = FakeTerminal.instances[i];
    if (!t) throw new Error(`no FakeTerminal at ${i}`);
    return t;
  }

  it("writes output straight through while the session is the visible one", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");

    fire("session-output", { id: "corral/hulling", data: "YQ==" });

    // "a" decoded from base64.
    expect(termOf(0).write).toHaveBeenCalledWith(new Uint8Array([97]));
  });

  it("keeps writing hidden output to the terminal in order so its screen stays exact", async () => {
    // A TUI paints with diffs against what it believes is on the terminal;
    // xterm must see every byte in order, hidden or not, or the later
    // frames land on the wrong cells.
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    const hulling = termOf(0);
    hulling.write.mockClear();

    fire("session-output", { id: "corral/hulling", data: "YQ==" }); // "a"
    fire("session-output", { id: "corral/hulling", data: "Yg==" }); // "b"
    mgr.hideAll();
    fire("session-output", { id: "corral/hulling", data: "Yw==" }); // "c"
    await mgr.show("corral/hulling");

    const writes = hulling.write.mock.calls.map((c) =>
      Array.from(c[0] as Uint8Array),
    );
    expect(writes).toEqual([[97], [98], [99]]);
  });

  it("still surfaces the opencode2 hint for a hidden session", async () => {
    useStore.setState((s) => ({
      settings: { ...s.settings, harness: "opencode2" },
      toasts: [],
    }));
    try {
      const mgr = new SessionManager({ container, fontSize: 13 });
      await mgr.show("corral/hulling");
      await mgr.show("corral/milking");

      fire("session-output", {
        id: "corral/hulling",
        data: "SW52YWxpZCBvcGVuY29kZS9vcGVuYWktY29tcGF0aWJsZS1jaGF0IHN0cmVhbSBldmVudA==",
      });

      expect(
        useStore
          .getState()
          .toasts.some((t) => t.detail?.includes("Updating OpenCode v2")),
      ).toBe(true);
    } finally {
      useStore.setState((s) => ({
        settings: { ...s.settings, harness: "claude" },
      }));
    }
  });

  it("writes the attach scrollback once and flushes what arrived during the await after it", async () => {
    // Output that lands while `attach_session` is in flight is parked (there
    // is no screen yet), then written after the scrollback — never twice.
    let release: () => void = () => {};
    attachSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              info: {},
              buffer: [97], // "a" — the snapshot covers the whole stream so far
              total_output: 1,
            });
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });

    const showing = mgr.show("corral/hulling");
    // "a" (stream byte 0) was already in the snapshot's buffer; its event is
    // still in flight and lands now, while the attach is pending.
    fire("session-output", { id: "corral/hulling", data: "YQ==" }); // "a"
    // "b" is new output from after the snapshot.
    fire("session-output", { id: "corral/hulling", data: "Yg==" }); // "b"
    release();
    await showing;

    const hulling = termOf(0);
    const writes = hulling.write.mock.calls
      .map((c) => new TextDecoder().decode(c[0] as Uint8Array))
      .join("");
    expect(writes).toBe("ab");
  });

  it("does not write the in-flight snapshot bytes twice when they arrive after the attach", async () => {
    // The backend queues each session-output event on the main loop after
    // pushing to its scrollback, so the snapshot can include a chunk whose
    // event reaches the webview after the attach resolved. That chunk is in
    // `attach.buffer` and in the post-attach events; it must appear once.
    let release: () => void = () => {};
    attachSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              info: {},
              buffer: [97, 98], // "ab"
              total_output: 2,
            });
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });
    const showing = mgr.show("corral/hulling");
    release();
    await showing;
    // "ab" was in the snapshot; its events arrive now, then "c" is new.
    fire("session-output", { id: "corral/hulling", data: "YWI=" }); // "ab"
    fire("session-output", { id: "corral/hulling", data: "Yw==" }); // "c"

    const hulling = termOf(0);
    const written = hulling.write.mock.calls
      .map((c) => new TextDecoder().decode(c[0] as Uint8Array))
      .join("");
    expect(written).toBe("abc");
  });

  it("nudges the TUI to repaint when the attach scrollback was trimmed", async () => {
    // A capped scrollback is a suffix of the stream; replaying it onto a
    // blank terminal leaves holes in a diff-painted TUI screen. After it is
    // written, SIGWINCH (a one-row resize and back) makes the TUI repaint.
    attachSession.mockResolvedValue({
      info: {},
      buffer: [97],
      total_output: 5000,
    });
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");

    const rows = termOf(0).rows;
    const calls = resizeSession.mock.calls.map(
      (c) => c[0] as { id: string; rows: number; cols: number },
    );
    // The nudge: rows-1 then back to the fitted size by the fit's own call.
    expect(calls.some((c) => c.rows === rows - 1)).toBe(true);
    expect(calls[calls.length - 1].rows).toBe(rows);
  });

  it("does not nudge when the attach scrollback is complete", async () => {
    attachSession.mockResolvedValue({
      info: {},
      buffer: [97],
      total_output: 1,
    });
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");

    const calls = resizeSession.mock.calls.map((c) => c[0] as { rows: number });
    const rows = termOf(0).rows;
    expect(calls.some((c) => c.rows === rows - 1)).toBe(false);
  });

  it("writes the exit marker after the last output for a hidden session", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    const hulling = termOf(0);
    hulling.write.mockClear();

    fire("session-output", { id: "corral/hulling", data: "aGk=" }); // "hi"
    fire("session-exit", { id: "corral/hulling", code: 0, killed: false });

    const written = hulling.write.mock.calls.map((c) => textOf(c[0])).join("");
    expect(written.indexOf("hi")).toBeGreaterThanOrEqual(0);
    expect(written.indexOf("hi")).toBeLessThan(
      written.indexOf("[agent exited (0)]"),
    );
  });

  it("does not lose output parked during a failed attach", async () => {
    let release: (err: Error) => void = () => {};
    attachSession.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          release = (err) => reject(err);
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });
    const showing = mgr.show("corral/hulling");
    fire("session-output", { id: "corral/hulling", data: "YQ==" }); // "a"
    release(new Error("gone"));
    await showing;

    const written = termOf(0)
      .write.mock.calls.map((c) => textOf(c[0]))
      .join("");
    expect(written).toContain("a");
    expect(written).toContain("failed to attach");
    // Output parked before the failure stays above the error marker.
    expect(written.indexOf("a")).toBeLessThan(
      written.indexOf("failed to attach"),
    );
  });
});

describe("SessionManager session replacement", () => {
  let container: HTMLDivElement;

  function termOf(i: number): FakeTerminal {
    const t = FakeTerminal.instances[i];
    if (!t) throw new Error(`no FakeTerminal at ${i}`);
    return t;
  }

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    resizeSession.mockClear();
    writeSession.mockClear();
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("starts byte accounting over for a new spawn so the attach overlap is right", async () => {
    // Session 1 produced/emitted bytes before being replaced. When session 2
    // starts, the terminal is reused (same xterm), and the new spawn's attach
    // must compare its snapshot against *its* received count, not the old
    // spawn's — otherwise the in-flight chunk already in the snapshot would
    // be written twice.
    attachSession.mockResolvedValueOnce({
      info: { session_seq: 1 },
      buffer: [97, 98, 99, 100],
      total_output: 4,
    });
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "YWJjZA==", // "abcd"
    });
    const term = termOf(0);
    term.write.mockClear();

    // Replacement: the backend restarts the counters.
    mgr.trackSession("corral/hulling", 2);
    let release: () => void = () => {};
    attachSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              info: { session_seq: 2 },
              buffer: [120], // "x"
              total_output: 1,
            });
        }),
    );
    const showing = mgr.show("corral/hulling");
    // The new spawn's "x" event arrives while the attach is pending.
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "eA==",
    });
    release();
    await showing;

    const written = term.write.mock.calls.map((c) => textOf(c[0])).join("");
    expect(written).toBe("x");
  });

  it("drops late events carrying an older spawn's seq", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "YQ==", // "a"
    });
    const term = termOf(0);
    term.write.mockClear();

    mgr.trackSession("corral/hulling", 2);
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "Yg==", // late "b" from the old spawn
    });
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "Yw==", // "c"
    });
    const written = term.write.mock.calls.map((c) => textOf(c[0])).join("");
    expect(written).toBe("c");
  });

  it("adopts a higher spawn seq from an event that arrives before start resolves", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "YQ==", // "a"
    });
    // New spawn's first event lands before trackSession is called.
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "Yg==", // "b"
    });
    mgr.trackSession("corral/hulling", 2);
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "Yw==", // "c"
    });
    // An older spawn's event is still refused after adoption.
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "ZA==", // "d"
    });
    const written = termOf(0)
      .write.mock.calls.map((c) => textOf(c[0]))
      .join("");
    expect(written).toBe("abc");
  });

  it("ignores a late exit event from a replaced spawn, including its onExit", async () => {
    const onExit = vi.fn();
    const mgr = new SessionManager({ container, fontSize: 13, onExit });
    await mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "YQ==",
    });
    mgr.trackSession("corral/hulling", 2);
    const term = termOf(0);
    term.write.mockClear();

    fire("session-exit", {
      id: "corral/hulling",
      session_seq: 1,
      code: 0,
      killed: true,
    });
    const written = term.write.mock.calls.map((c) => textOf(c[0])).join("");
    expect(written).not.toContain("[agent stopped]");
    // The store's session entry is the replacement now: an old spawn's exit
    // must not flip it to not-running or fire the exit notification.
    expect(onExit).not.toHaveBeenCalled();
  });

  it("drops a parked UTF-8 tail on exit so the next session's first byte is intact", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = termOf(0);
    term.write.mockClear();

    // "…" is E2 80 A6; send only its first two bytes, then the session ends.
    const lead = btoa(String.fromCharCode(0xe2, 0x80));
    fire("session-output", { id: "corral/hulling", data: lead });
    fire("session-exit", { id: "corral/hulling", code: 0, killed: true });
    term.write.mockClear();

    // Next session's first chunk starts with ASCII; it must not get E2 80.
    fire("session-output", { id: "corral/hulling", data: "YQ==" }); // "a"
    const written = term.write.mock.calls.map((c) => c[0] as Uint8Array);
    expect(new TextDecoder().decode(written[0])).toBe("a");
  });

  it("drops a stale spawn's event that arrives during a fresh terminal's first attach", async () => {
    // No spawn is tracked yet when a fresh terminal starts attaching (e.g.
    // after a webview reload). A replaced spawn's leftover event lands while
    // the attach is in flight; the reply names the current spawn. The stale
    // event's bytes must neither be written nor counted toward the overlap.
    let release: () => void = () => {};
    attachSession
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({
                info: { session_seq: 2 },
                buffer: [120], // "x" — the current spawn's scrollback
                total_output: 1,
              });
          }),
      )
      .mockResolvedValueOnce({
        info: { session_seq: 2 },
        buffer: [120],
        total_output: 1,
      });
    const mgr = new SessionManager({ container, fontSize: 13 });
    const showing = mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1, // old spawn's late event
      data: "b2xk", // "old"
    });
    release();
    await showing;

    const written = termOf(0)
      .write.mock.calls.map((c) => textOf(c[0]))
      .join("");
    expect(written).toBe("x");
    expect(written).not.toContain("old");
  });

  it("skips bytes the attach snapshot already covers but whose events arrive later", async () => {
    // The snapshot holds "ab" (`total_output` 2). Its "b" event arrives while
    // attaching (parked), and the "c" event is still in flight when the
    // attach resolves. `overlap` is 2: the parked "b" is dropped from the
    // parked chunk, and the leftover 1 byte is skipped from the front of the
    // next event ("c" from "cd"), leaving "d" as genuinely new output.
    let release: () => void = () => {};
    attachSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              info: { session_seq: 1 },
              buffer: [97, 98], // "ab"
              total_output: 2,
            });
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });
    const showing = mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "Yg==", // "b" — already in the snapshot
    });
    release();
    await showing;
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "Y2Q=", // "cd" — "c" is skipped, "d" written
    });

    const written = termOf(0)
      .write.mock.calls.map((c) => textOf(c[0]))
      .join("");
    expect(written).toBe("abd");
  });

  it("re-attaches when an attach reply names a spawn that has since been replaced", async () => {
    let release: () => void = () => {};
    attachSession
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({
                info: { session_seq: 1 },
                buffer: [97], // old session's scrollback
                total_output: 1,
              });
          }),
      )
      .mockResolvedValueOnce({
        info: { session_seq: 2 },
        buffer: [120, 121], // "xy" — the new spawn's scrollback
        total_output: 2,
      });
    const mgr = new SessionManager({ container, fontSize: 13 });
    const showing = mgr.show("corral/hulling");
    // The old session was replaced while its attach was still in flight.
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "eg==",
    });
    release();
    await showing;

    expect(attachSession).toHaveBeenCalledTimes(2);
    // The stale scrollback was not written; the re-attach's was.
    const written = termOf(0)
      .write.mock.calls.map((c) => textOf(c[0]))
      .join("");
    expect(written).not.toContain("a");
    expect(written).toContain("xy");
  });

  it("keeps the new spawn's parked output when trackSession drops the old spawn's", async () => {
    let release: () => void = () => {};
    attachSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ info: { session_seq: 1 }, buffer: [], total_output: 0 });
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });
    const showing = mgr.show("corral/hulling");
    // Old spawn's message, then the replacement starts: its first event lands
    // while the terminal is still attaching for the old spawn.
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "b2xk", // "old"
    });
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "bmV3", // "new"
    });
    mgr.trackSession("corral/hulling", 2);
    release();
    await showing;

    const written = termOf(0)
      .write.mock.calls.map((c) => textOf(c[0]))
      .join("");
    expect(written).not.toContain("old");
    expect(written).toContain("new");
  });

  it("drops an old spawn's parked exit marker when trackSession starts a new spawn", async () => {
    let release: () => void = () => {};
    attachSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ info: { session_seq: 1 }, buffer: [], total_output: 0 });
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });
    const showing = mgr.show("corral/hulling");
    // Old spawn exits while the new terminal is attaching: its marker is
    // parked under the old spawn's seq.
    fire("session-exit", {
      id: "corral/hulling",
      session_seq: 1,
      code: 0,
      killed: true,
    });
    // The replacement starts; its first event lands and trackSession runs.
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "bmV3", // "new"
    });
    mgr.trackSession("corral/hulling", 2);
    release();
    await showing;

    const written = termOf(0)
      .write.mock.calls.map((c) => textOf(c[0]))
      .join("");
    expect(written).not.toContain("[agent stopped]");
    expect(written).toContain("new");
  });

  it("drops parked old-spawn output when trackSession runs while the old attach is in flight", async () => {
    // The realistic replace order: the terminal is still attaching for spawn
    // 1, spawn-1 output is parked, then `start_session` for spawn 2 resolves
    // (`trackSession(2)`) before any spawn-2 event or attach reply arrives.
    let release: () => void = () => {};
    attachSession
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({
                info: { session_seq: 1 },
                buffer: [],
                total_output: 0,
              });
          }),
      )
      .mockResolvedValueOnce({
        info: { session_seq: 2 },
        buffer: [120], // "x" — spawn 2's scrollback
        total_output: 1,
      });
    const mgr = new SessionManager({ container, fontSize: 13 });
    const showing = mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "b2xk", // "old"
    });
    mgr.trackSession("corral/hulling", 2);
    // The old spawn's exit slips in after trackSession, before any spawn-2
    // event: it must be ignored (not written, no marker parked).
    fire("session-exit", {
      id: "corral/hulling",
      session_seq: 1,
      code: 0,
      killed: true,
    });
    release();
    await showing;

    const written = termOf(0)
      .write.mock.calls.map((c) => textOf(c[0]))
      .join("");
    expect(written).toBe("x");
  });

  it("drops live output stamped with an older spawn after trackSession", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "YQ==", // "a"
    });
    mgr.trackSession("corral/hulling", 2);
    const term = termOf(0);
    term.write.mockClear();

    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "b2xk", // "old" — stale
    });
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "bmV3", // "new"
    });
    const written = term.write.mock.calls.map((c) => textOf(c[0])).join("");
    expect(written).toBe("new");
  });

  it("treats trackSession without a seq as starting over with no spawn identity", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: "YQ==", // "a"
    });
    const term = termOf(0);
    term.write.mockClear();

    // No seq to compare against: tracking resets to "unknown spawn", so the
    // next identified event is accepted provisionally (and its seq adopted).
    mgr.trackSession("corral/hulling");
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 2,
      data: "bmV3", // "new"
    });
    const written = term.write.mock.calls.map((c) => textOf(c[0])).join("");
    expect(written).toBe("new");
  });
});

describe("SessionManager terminal report", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    dumpSessionTerminal.mockClear();
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("returns null without writing when no session is active", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    expect(await mgr.dumpActive()).toBeNull();
    expect(dumpSessionTerminal).not.toHaveBeenCalled();
  });

  it("reports a failed dump and returns null", async () => {
    useStore.setState({ toasts: [] });
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    dumpSessionTerminal.mockRejectedValueOnce(new Error("disk full"));
    expect(await mgr.dumpActive()).toBeNull();
    expect(
      useStore.getState().toasts.some((t) => t.output?.includes("disk full")),
    ).toBe(true);
  });

  it("writes the screen and the event log through dump_session_terminal", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    // One visible chunk, then the same session hidden and re-shown, so the
    // report has both visible and hidden output events to show.
    fire("session-output", { id: "corral/hulling", data: "aGk=" });
    mgr.hideAll();
    fire("session-output", { id: "corral/hulling", data: "dGhlcmU=" });
    await mgr.show("corral/hulling");

    const term = FakeTerminal.instances[0];
    term.getCellText = [
      ["h", "i"],
      ["o", "k"],
    ];
    term.isWrapped = [false, true];

    expect(await mgr.dumpActive()).toBe("/data/corral/terminal-dump.json");
    expect(dumpSessionTerminal).toHaveBeenCalledTimes(1);
    const report = JSON.parse(dumpSessionTerminal.mock.calls[0][0].report);
    expect(report.id).toBe("corral/hulling");
    // The screen keeps the full cell grid and the wrapped flag.
    expect(report.lines.lines[1][0]).toBe(1);
    expect(report.lines.lines[1][1].trimEnd()).toBe("ok");
    // The grid is full width, so a row printed short and a row that exactly
    // filled the line are distinguishable (see `bufferLines`).
    expect(report.lines.lines[1][1]).toHaveLength(term.cols);
    expect(report.lines.lines[1][2]).toBe(true);
    // Both output chunks are in the log, in arrival order, with the
    // visible/hidden distinction recorded.
    const kinds = report.events.map((e: { kind: string }) => e.kind);
    expect(kinds).toContain("output");
    const outputs = report.events.filter(
      (e: { kind: string }) => e.kind === "output",
    );
    expect(
      outputs.map((e: { detail: { head: string } }) => e.detail.head),
    ).toEqual(["hi", "there"]);
    expect(
      outputs.map((e: { detail: { active: boolean } }) => e.detail.active),
    ).toEqual([true, false]);
  });
});

describe("SessionManager terminal report payloads", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    dumpSessionTerminal.mockClear();
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("keeps sequence numbers, full payloads and a write trace", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    fire("session-output", { id: "corral/hulling", data: "aGk=" }); // "hi"
    await mgr.dumpActive();
    const report = JSON.parse(dumpSessionTerminal.mock.calls[0][0].report);
    const output = report.events.find(
      (e: { kind: string }) => e.kind === "output",
    );
    expect(output.detail.seq).toBe(1);
    expect(output.payload).toBe("aGk=");
    const writes = report.events.filter(
      (e: { kind: string }) => e.kind === "write",
    );
    expect(writes.at(-1).detail.src).toBe("live:1");
    expect(writes.at(-1).detail.len).toBe(2);
  });
});

describe("SessionManager UTF-8 chunk carry", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    FakeTerminal.instances.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("does not hand xterm a split multi-byte character across events", async () => {
    // `…` is E2 80 A6 — split after E2 80, which xterm's decoder mishandles.
    // The first chunk's write must stop before E2, and the next write start
    // with E2 80 A6.
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];
    term.write.mockClear();

    const part1 = new Uint8Array([
      ...new TextEncoder().encode("ab"),
      0xe2,
      0x80,
    ]);
    const part2 = new Uint8Array([0xa6, ...new TextEncoder().encode("cd")]);
    fire("session-output", {
      id: "corral/hulling",
      data: btoa(String.fromCharCode(...part1)),
    });
    fire("session-output", {
      id: "corral/hulling",
      data: btoa(String.fromCharCode(...part2)),
    });

    const written = term.write.mock.calls.map((c) => c[0] as Uint8Array);
    expect(
      written.every((w) => {
        const s = new TextDecoder("utf-8", { fatal: true }).decode(w);
        return s.length > 0;
      }),
    ).toBe(true);
    expect(new TextDecoder().decode(written[0])).toBe("ab");
    expect(new TextDecoder().decode(written[1])).toBe("…cd");
  });
});

const PULL_PLATFORM = {
  cli_link_supported: true,
  is_macos: false,
  co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
  session_output_pull: true,
};
const NO_PULL_PLATFORM = { ...PULL_PLATFORM, session_output_pull: false };

describe("SessionManager pull transport (macOS)", () => {
  let container: HTMLDivElement;
  /** Every manager created in a test, so `afterEach` can stop their pull
   * loops — otherwise an earlier test's loop keeps polling the shared
   * `readSessionOutput` mock into the next test. */
  const managers: { closeAll(): void }[] = [];
  const newManager = (
    opts: ConstructorParameters<typeof SessionManager>[0],
  ) => {
    const mgr = new SessionManager(opts);
    managers.push({
      closeAll: () => {
        for (const id of [
          "corral/hulling",
          "corral/unshown",
          "corral/double",
        ]) {
          mgr.closeTerminal(id);
          mgr.forgetSession(id);
        }
        mgr.stopAllPullLoops();
      },
    });
    return mgr;
  };
  const b64 = (s: string) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  const flush = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
  };

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    readSessionOutput.mockReset();
    setOutputTransport.mockClear();
    FakeTerminal.instances.length = 0;
    useStore.setState({ sessions: new Map() });
    container = document.createElement("div");
    document.body.appendChild(container);
    // The backend's compile-time platform facts are how the frontend learns
    // to pull (not the user agent): seed the store as `bootstrap()` would.
    useStore.setState({ platform: PULL_PLATFORM });
  });

  afterEach(() => {
    for (const m of managers.splice(0)) m.closeAll();
    listeners.clear();
    readSessionOutput.mockReset();
    useStore.setState({ platform: NO_PULL_PLATFORM, sessions: new Map() });
  });

  it("tells the backend to switch to pulls and reads output in order from the attach position", async () => {
    attachSession.mockResolvedValue({
      info: { session_seq: 1 },
      buffer: Array.from(new TextEncoder().encode("hi")),
      total_output: 2,
    });
    readSessionOutput
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 5,
        contiguous: true,
        data: b64("abc"),
      })
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 5,
        contiguous: true,
        data: "",
      });

    const mgr = newManager({ container, fontSize: 13 });
    await Promise.resolve();
    expect(setOutputTransport).toHaveBeenCalledWith({ macos: true });
    await mgr.show("corral/hulling");
    await flush();

    expect(readSessionOutput).toHaveBeenCalledWith({
      id: "corral/hulling",
      after: 2,
      sessionSeq: 1,
    });
    const term = FakeTerminal.instances[0];
    const liveWrites = term.write.mock.calls
      .map((c) => [c[0], textOf(c[0])] as const)
      .filter(([, t]) => !t.includes("reset"));
    // First write is the attach scrollback ("hi"), then the pulled batch.
    expect(liveWrites.map(([, t]) => t)).toEqual(["hi", "abc"]);
  });

  it("ignores session-output events as bytes and only uses them as wake-ups", async () => {
    attachSession.mockResolvedValue({
      info: { session_seq: 1 },
      buffer: [],
      total_output: 0,
    });
    let resolvePull: ((v: unknown) => void) | undefined;
    readSessionOutput.mockImplementationOnce(
      () =>
        new Promise<unknown>((r) => {
          resolvePull = r;
        }),
    );
    const mgr = newManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await flush();

    const term = FakeTerminal.instances[0];
    term.write.mockClear();
    // A push event must not be written directly on the pull path.
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: b64("xx"),
    });
    expect(term.write).not.toHaveBeenCalled();

    resolvePull!({ session_seq: 1, cursor: 0, contiguous: true, data: "" });
    await flush();
    expect(term.write).not.toHaveBeenCalled();
  });

  it("re-attaches when the backend reports a non-contiguous reply", async () => {
    attachSession
      .mockResolvedValueOnce({
        info: { session_seq: 1 },
        buffer: Array.from(new TextEncoder().encode("old")),
        total_output: 3,
      })
      .mockResolvedValueOnce({
        info: { session_seq: 1 },
        buffer: Array.from(new TextEncoder().encode("oldnew")),
        total_output: 6,
      });
    readSessionOutput
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 6,
        contiguous: false,
        data: "",
      })
      .mockResolvedValue({
        session_seq: 1,
        cursor: 6,
        contiguous: true,
        data: "",
      });

    const mgr = newManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await flush();

    expect(attachSession).toHaveBeenCalledTimes(2);
    expect(readSessionOutput).toHaveBeenLastCalledWith({
      id: "corral/hulling",
      after: 6,
      sessionSeq: 1,
    });
  });

  it("re-attaches when the spawn changes underneath the pull loop", async () => {
    attachSession
      .mockResolvedValueOnce({
        info: { session_seq: 1 },
        buffer: [],
        total_output: 0,
      })
      .mockResolvedValueOnce({
        info: { session_seq: 2 },
        buffer: [],
        total_output: 0,
      });
    readSessionOutput.mockResolvedValueOnce({
      session_seq: 2,
      cursor: 0,
      contiguous: false,
      data: "",
    });
    const mgr = newManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await flush();
    expect(attachSession).toHaveBeenCalledTimes(2);
  });

  it("pulls a tracked session even before its terminal is shown", async () => {
    readSessionOutput
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 3,
        contiguous: true,
        data: b64("hey"),
      })
      .mockResolvedValue({
        session_seq: 1,
        cursor: 3,
        contiguous: true,
        data: "",
      });
    const onOutput = vi.fn();
    const mgr = newManager({
      container,
      fontSize: 13,
      onOutput,
    });
    mgr.trackSession("corral/hulling", 1);
    await flush();

    expect(onOutput).toHaveBeenCalledWith("corral/hulling");
    expect(readSessionOutput).toHaveBeenCalledWith({
      id: "corral/hulling",
      after: 0,
      sessionSeq: 1,
    });
    // No terminal exists yet, so nothing was written anywhere.
    expect(FakeTerminal.instances).toHaveLength(0);

    // When the terminal is finally shown it gets the backend's scrollback
    // and the loop resumes from there rather than replaying the live batch.
    attachSession.mockResolvedValue({
      info: { session_seq: 1 },
      buffer: Array.from(new TextEncoder().encode("hey")),
      total_output: 3,
    });
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 3,
      contiguous: true,
      data: "",
    });
    await mgr.show("corral/hulling");
    await flush();
    const term = FakeTerminal.instances[0];
    expect(term.write.mock.calls.map((c) => textOf(c[0]))).toContain("hey");
    expect(readSessionOutput).toHaveBeenLastCalledWith({
      id: "corral/hulling",
      after: 3,
      sessionSeq: 1,
    });
  });

  it("uses the event transport when the platform facts say not to pull", async () => {
    useStore.setState({ platform: NO_PULL_PLATFORM });
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    const mgr = newManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];
    term.write.mockClear();
    fire("session-output", { id: "corral/hulling", data: b64("ok") });
    expect(term.write.mock.calls.map((c) => textOf(c[0]))).toContain("ok");
    expect(readSessionOutput).not.toHaveBeenCalled();
  });

  it("a session-output push wakes a sleeping pull loop into pulling again", async () => {
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 0,
      contiguous: true,
      data: "",
    });
    const mgr = newManager({ container, fontSize: 13 });
    mgr.trackSession("corral/hulling", 1);
    await flush();
    // Let the loop reach its caught-up sleep.
    await new Promise((r) => setTimeout(r, 20));
    const before = readSessionOutput.mock.calls.length;
    expect(before).toBeGreaterThanOrEqual(1);
    // A push must make it poll again promptly (not wait out the idle timer).
    fire("session-output", {
      id: "corral/hulling",
      session_seq: 1,
      data: b64("hi"),
    });
    await flush();
    expect(readSessionOutput.mock.calls.length).toBeGreaterThan(before);
    mgr.forgetSession("corral/hulling");
  });

  it("a push that lands mid-pull re-pulls at once instead of waiting out the idle tick", async () => {
    // The race: the loop has a read_session_output in flight (already
    // computed, so it comes back empty); while it is in flight the backend
    // pushes a session-output wake-up for fresh bytes. The wake-up must not
    // be lost — the loop should issue another pull immediately rather than
    // going to sleep for PULL_IDLE_MS.
    let resolveFirst: ((v: unknown) => void) | undefined;
    readSessionOutput.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 0,
      contiguous: true,
      data: "",
    });
    vi.useFakeTimers();
    try {
      const mgr = newManager({ container, fontSize: 13 });
      mgr.trackSession("corral/hulling", 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(readSessionOutput).toHaveBeenCalledTimes(1);
      // The loop is now parked on the first (in-flight) pull.
      fire("session-output", {
        id: "corral/hulling",
        session_seq: 1,
        data: b64("hi"),
      });
      // The in-flight pull answers empty — computed before the new bytes.
      resolveFirst?.({ session_seq: 1, cursor: 0, contiguous: true, data: "" });
      await vi.advanceTimersByTimeAsync(0);
      // Re-pulled immediately, without needing the 250 ms idle tick.
      expect(readSessionOutput.mock.calls.length).toBeGreaterThanOrEqual(2);
      mgr.forgetSession("corral/hulling");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops polling a session the backend no longer knows", async () => {
    vi.useFakeTimers();
    try {
      readSessionOutput.mockReset();
      readSessionOutput.mockRejectedValue(new Error("session not found"));
      const mgr = newManager({ container, fontSize: 13 });
      mgr.trackSession("corral/hulling", 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(readSessionOutput).toHaveBeenCalledTimes(1);
      // No further attempts on the 250 ms timer either.
      await vi.advanceTimersByTimeAsync(1000);
      expect(readSessionOutput).toHaveBeenCalledTimes(1);
      mgr.forgetSession("corral/hulling");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops an unshown session's pull loop on its exit even when no seq was tracked", async () => {
    useStore.setState({
      sessions: new Map([
        [
          "corral/hulling",
          {
            id: "corral/hulling",
            project: "corral",
            feature: "hulling",
            running: true,
            exit_code: null,
            killed: false,
            waiting: false,
            last_summary: null,
            session_seq: 1,
          },
        ],
      ]),
    });
    const onExit = vi.fn();
    attachSession.mockResolvedValue({
      info: { session_seq: 1 },
      buffer: [],
      total_output: 0,
    });
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 0,
      contiguous: true,
      data: "",
    });
    const mgr = newManager({ container, fontSize: 13, onExit });
    // Tracked without a seq (the seq isn't known to the loop) — the store
    // holds the session as running.
    mgr.trackSession("corral/hulling");
    await flush();
    expect(readSessionOutput).toHaveBeenCalled();
    readSessionOutput.mockClear();
    // On exit the loop drains the last batch (the PTY wrote it just before
    // the exit event, with no push wake-up), then stops once the backend
    // reports nothing left.
    readSessionOutput.mockResolvedValue({
      session_seq: 1,
      cursor: 0,
      contiguous: true,
      data: "",
    });
    fire("session-exit", {
      id: "corral/hulling",
      session_seq: 1,
      code: 0,
      killed: false,
      resume_failed: false,
    });
    expect(onExit).toHaveBeenCalledWith("corral/hulling", 0, false);
    await flush();
    expect(readSessionOutput).toHaveBeenCalledTimes(1);
    const calls = readSessionOutput.mock.calls.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(readSessionOutput).toHaveBeenCalledTimes(calls);
  });

  it("drains the exiting session's last batch to the terminal before stopping", async () => {
    attachSession.mockResolvedValue({
      info: { session_seq: 1 },
      buffer: Array.from(new TextEncoder().encode("hi")),
      total_output: 2,
    });
    readSessionOutput
      .mockResolvedValue({
        session_seq: 1,
        cursor: 2,
        contiguous: true,
        data: "",
      })
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 6,
        contiguous: true,
        data: b64("bye!"),
      })
      .mockResolvedValue({
        session_seq: 1,
        cursor: 6,
        contiguous: true,
        data: "",
      });
    const mgr = newManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await flush();
    const term = FakeTerminal.instances[0];
    term.write.mockClear();
    // `session-output` events are only wake-ups on the pull path; the exit
    // event is what tells the loop to drain and stop.
    readSessionOutput.mockReset();
    readSessionOutput
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 6,
        contiguous: true,
        data: b64("bye!"),
      })
      .mockResolvedValue({
        session_seq: 1,
        cursor: 6,
        contiguous: true,
        data: "",
      });
    fire("session-exit", {
      id: "corral/hulling",
      session_seq: 1,
      code: 0,
      killed: false,
      resume_failed: false,
    });
    await flush();
    expect(term.write.mock.calls.map((c) => textOf(c[0]))).toContain("bye!");
    const calls = readSessionOutput.mock.calls.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(readSessionOutput).toHaveBeenCalledTimes(calls);
  });

  it("a trackSession re-attach on a shown terminal parks the pull loop until the new baseline is pinned", async () => {
    attachSession
      .mockResolvedValueOnce({
        info: { session_seq: 1 },
        buffer: Array.from(new TextEncoder().encode("old")),
        total_output: 3,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseAttach = () =>
              resolve({
                info: { session_seq: 2 },
                buffer: Array.from(new TextEncoder().encode("new")),
                total_output: 3,
              });
          }),
      );
    let releaseAttach: () => void = () => {};
    readSessionOutput
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 3,
        contiguous: true,
        data: "",
      })
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 3,
        contiguous: true,
        data: b64("old-late"),
      })
      .mockResolvedValue({
        session_seq: 2,
        cursor: 3,
        contiguous: true,
        data: "",
      });
    const mgr = newManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await flush();
    const term = FakeTerminal.instances[0];
    term.write.mockClear();

    mgr.trackSession("corral/hulling", 2);
    await flush();
    // The re-attach is still waiting on the backend: the pull loop must not
    // have issued a pull for the new spawn yet (it would race the scrollback
    // replay and could write the same batch twice).
    expect(readSessionOutput).toHaveBeenCalledTimes(1);
    releaseAttach();
    await flush();
    // The terminal already shows the previous spawn's screen: the new spawn's
    // scrollback is not replayed on top of it (same rule as the event path),
    // and the loop resumes from the pinned baseline rather than the old
    // offset.
    expect(term.write).not.toHaveBeenCalled();
    expect(readSessionOutput).toHaveBeenLastCalledWith({
      id: "corral/hulling",
      after: 3,
      sessionSeq: 2,
    });
  });

  it("a re-attach whose new spawn is already ahead of the old offset drains the gap instead of skipping it", async () => {
    // Spawn 1 got only 3 bytes drawn; spawn 2 has produced 6 by the time its
    // attach reply arrives. The old offset (3) is below spawn 2's total (6):
    // the bytes [3, 6) belong to spawn 2 and are unread — they must be pulled
    // and written, not jumped over by pinning the baseline to 6.
    attachSession
      .mockResolvedValueOnce({
        info: { session_seq: 1 },
        buffer: Array.from(new TextEncoder().encode("old")),
        total_output: 3,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseAttach = () =>
              resolve({
                info: { session_seq: 2 },
                buffer: Array.from(new TextEncoder().encode("NEWNEW")),
                total_output: 6,
              });
          }),
      );
    let releaseAttach: () => void = () => {};
    readSessionOutput
      .mockResolvedValueOnce({
        session_seq: 1,
        cursor: 3,
        contiguous: true,
        data: "",
      })
      .mockResolvedValueOnce({
        session_seq: 2,
        cursor: 6,
        contiguous: true,
        data: b64("NEWNEW"),
      })
      .mockResolvedValue({
        session_seq: 2,
        cursor: 6,
        contiguous: true,
        data: "",
      });
    const mgr = newManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await flush();
    const term = FakeTerminal.instances[0];
    term.write.mockClear();

    mgr.trackSession("corral/hulling", 2);
    await flush();
    releaseAttach();
    await flush();
    // The gap [3, 6) of spawn 2 is pulled from the old offset and written;
    // the loop then settles at the new baseline (6).
    const written = term.write.mock.calls.map((c) => textOf(c[0])).join("");
    expect(written).toContain("NEWNEW");
    expect(readSessionOutput).toHaveBeenLastCalledWith({
      id: "corral/hulling",
      after: 6,
      sessionSeq: 2,
    });
  });
});

describe("SessionManager PTY error surfacing", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listeners.clear();
    attachSession.mockReset();
    attachSession.mockResolvedValue({ info: {}, buffer: [] });
    writeSession.mockReset();
    writeSession.mockResolvedValue(undefined);
    resizeSession.mockReset();
    resizeSession.mockResolvedValue(undefined);
    useStore.setState({ toasts: [] });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  it("shows one error toast (count 1) across repeated write failures", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    writeSession.mockRejectedValue("session not found");

    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    term?.emitData("a");
    term?.emitData("b");
    term?.emitData("c");
    await Promise.resolve();

    const { toasts } = useStore.getState();
    expect(toasts).toHaveLength(1);
    // The dedup mark means only the first failure reaches showError; without
    // it the toast is bumped and count climbs to 3.
    expect(toasts[0]).toMatchObject({
      kind: "error",
      subject: "corral/hulling",
      output: "session not found",
      count: 1,
    });
  });

  it("shows one toast when only resize fails (no write attempted)", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    resizeSession.mockRejectedValue("session not found");

    // The first output triggers the one reannounced resize; nothing types.
    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    await Promise.resolve();
    await Promise.resolve();

    expect(resizeSession).toHaveBeenCalledTimes(1);
    expect(writeSession).not.toHaveBeenCalled();
    const { toasts } = useStore.getState();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      kind: "error",
      subject: "corral/hulling",
      output: "session not found",
      count: 1,
    });
  });

  it("does not bump the toast when resize also fails after a write failure", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    writeSession.mockRejectedValue("session not found");
    resizeSession.mockRejectedValue("session not found");

    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    await Promise.resolve();
    await Promise.resolve();
    // The reannounced resize already failed first and made the one toast.
    expect(resizeSession).toHaveBeenCalledTimes(1);
    expect(useStore.getState().toasts[0]?.count).toBe(1);

    // A keystroke then fails too: still one toast, count stays 1.
    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    term?.emitData("a");
    await Promise.resolve();
    expect(writeSession).toHaveBeenCalled();
    const { toasts } = useStore.getState();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].count).toBe(1);
  });

  it("does not re-toast when a dying session's last output lands between failures", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    writeSession.mockRejectedValue("session not found");
    resizeSession.mockRejectedValue("session not found");

    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    term?.emitData("a");
    await Promise.resolve();
    // A trailing chunk arrives from the dead session; it must not clear the
    // mark and let the reannounced resize fire a second toast.
    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    await Promise.resolve();
    await Promise.resolve();

    const { toasts } = useStore.getState();
    expect(toasts).toHaveLength(1);
  });

  it("reports again after a successful PTY call proves the session is back", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    writeSession.mockRejectedValue("session not found");

    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    term?.emitData("a");
    await Promise.resolve();
    useStore.setState({ toasts: [] });

    // A successful write clears the mark, so the next failure reports again.
    writeSession.mockResolvedValue(undefined);
    term?.emitData("b");
    await Promise.resolve();
    writeSession.mockRejectedValue("session not found");
    term?.emitData("c");
    await Promise.resolve();

    const { toasts } = useStore.getState();
    expect(toasts).toHaveLength(1);
  });

  it("reports again after the session is restarted, even before any output", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    writeSession.mockRejectedValue("session not found");

    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    term?.emitData("a");
    await Promise.resolve();
    useStore.setState({ toasts: [] });

    // A restart replaces the PTY and reuses the terminal entry; no output has
    // arrived from the new spawn yet.
    mgr.resetSizeCache("corral/hulling");
    mgr.trackSession("corral/hulling", 2);
    term?.emitData("b");
    await Promise.resolve();

    expect(useStore.getState().toasts).toHaveLength(1);
  });

  it("clears the dead-session mark when the terminal is closed", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    writeSession.mockRejectedValue("session not found");

    const term = FakeTerminal.instances[FakeTerminal.instances.length - 1];
    term?.emitData("a");
    await Promise.resolve();

    mgr.closeTerminal("corral/hulling");
    await mgr.show("corral/hulling");
    useStore.setState({ toasts: [] });
    FakeTerminal.instances[FakeTerminal.instances.length - 1]?.emitData("b");
    await Promise.resolve();

    expect(useStore.getState().toasts).toHaveLength(1);
  });
});
