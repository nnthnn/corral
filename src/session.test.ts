import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "./store";

const listeners = new Map<string, (event: { payload: unknown }) => void>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((name: string, cb: (event: { payload: unknown }) => void) => {
    listeners.set(name, cb);
    return Promise.resolve(() => {});
  }),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: vi.fn(() => ({ onDragDropEvent: vi.fn() })),
}));

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readImage: vi.fn(),
  readText: vi.fn(),
  writeText: vi.fn(),
}));

const attachSession = vi.fn();
const writeSession = vi.fn().mockResolvedValue(undefined);
const resizeSession = vi.fn().mockResolvedValue(undefined);
vi.mock("./lib/tauri", () => ({
  invoke: (cmd: string, ...args: unknown[]) => {
    if (cmd === "attach_session") return attachSession(...args);
    if (cmd === "write_session") return writeSession(...args);
    if (cmd === "resize_session") return resizeSession(...args);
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
  onData = vi.fn();
  dispose = vi.fn();
  focus = vi.fn();
  hasSelection = vi.fn(() => false);
  getSelection = vi.fn(() => "");
  paste = vi.fn();
  options: Record<string, unknown> = {};
  rows = 24;
  cols = 80;
  unicode = { activeVersion: "6" };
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

const { SessionManager } = await import("./session");
const { readImage, readText, writeText } = await import(
  "@tauri-apps/plugin-clipboard-manager"
);

function keyEvent(key: string): KeyboardEvent {
  return {
    type: "keydown",
    key,
    ctrlKey: true,
    altKey: false,
    metaKey: false,
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent;
}

function fire(name: string, payload: unknown) {
  listeners.get(name)?.({ payload });
}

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
    vi.mocked(readText).mockReset();
    vi.mocked(readImage).mockReset();
    vi.mocked(writeText).mockReset();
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

  it("pastes text into the active session's terminal and submits it", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const term = FakeTerminal.instances[0];

    mgr.pasteToActive("hello from a check");

    expect(term.paste).toHaveBeenCalledWith("hello from a check");
    expect(writeSession).toHaveBeenCalledWith({
      id: "corral/hulling",
      data: "\r",
    });
  });

  it("does nothing when there's no active session", () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    expect(mgr.pasteToActive("no active session")).toBe(false);
    expect(writeSession).not.toHaveBeenCalled();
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
        .toasts.some((t) => t.message.includes("updating OpenCode v2")),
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
        .toasts.filter((t) => t.message.includes("updating OpenCode v2"));
    expect(hintToasts()).toHaveLength(1);

    // Removing and re-creating the same <project>/<feature> reuses the id, so
    // dispose must drop the "already hinted" mark or the hint never fires again.
    mgr.closeTerminal("corral/hulling");
    await mgr.show("corral/hulling");
    fire("session-output", { id: "corral/hulling", data: KNOWN_ERROR_B64 });

    expect(hintToasts()).toHaveLength(2);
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
    await vi.waitFor(() => expect(next?.focus).toHaveBeenCalled());
    xtermFocus.remove();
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

describe("SessionManager hidden-pane output", () => {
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

  it("queues output for a backgrounded session instead of writing it", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    // The first session is now hidden; anything it emits must be parked, not
    // paid for as an xterm parse+push.
    const hulling = termOf(0);
    hulling.write.mockClear();

    fire("session-output", { id: "corral/hulling", data: "YQ==" });

    expect(hulling.write).not.toHaveBeenCalled();
  });

  it("replays queued output in order once the pane is shown again", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    const hulling = termOf(0);
    hulling.write.mockClear();

    fire("session-output", { id: "corral/hulling", data: "YQ==" }); // "a"
    fire("session-output", { id: "corral/hulling", data: "Yg==" }); // "b"
    await mgr.show("corral/hulling");

    const writes = hulling.write.mock.calls.map((c) =>
      Array.from(c[0] as Uint8Array),
    );
    expect(writes).toEqual([[97], [98]]);
  });

  it("does not write a queued chunk while the whole terminal is hidden", async () => {
    // A worktree with no agent hides everything (`hideAll`); a live agent in
    // another worktree still streams, and must not render into a pane nobody
    // selected.
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    const hulling = termOf(0);
    hulling.write.mockClear();

    mgr.hideAll();
    fire("session-output", { id: "corral/hulling", data: "YQ==" });

    expect(hulling.write).not.toHaveBeenCalled();

    await mgr.show("corral/hulling");
    expect(hulling.write).toHaveBeenCalledWith(new Uint8Array([97]));
  });

  it("still surfaces the opencode2 hint for a hidden session", async () => {
    // Skipping `term.write` must not skip the rest of the listener: a
    // backgrounded session's update hint has to keep working.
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
          .toasts.some((t) => t.message.includes("updating OpenCode v2")),
      ).toBe(true);
      expect(termOf(0).write).not.toHaveBeenCalled();
    } finally {
      useStore.setState((s) => ({
        settings: { ...s.settings, harness: "claude" },
      }));
    }
  });

  it("does not write a chunk queued while attaching when attach's scrollback already has it", async () => {
    // The real double-replay risk: the terminal doesn't exist yet when output
    // arrives, so the chunk is queued; `createTerminal` then attaches, and
    // `attach_session`'s scrollback is a superset of everything queued, so
    // writing the queue on top would duplicate it. Attach is held open so the
    // chunk can land mid-await, and resolves a non-empty buffer.
    let release: () => void = () => {};
    attachSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ info: {}, buffer: [97] }); // "a"
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });

    const showing = mgr.show("corral/hulling");
    // Output arrives while the attach is still pending (entry exists, hidden).
    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    release();
    await showing;

    const hulling = termOf(0);
    const writes = hulling.write.mock.calls.map((c) =>
      Array.from(c[0] as Uint8Array),
    );
    // Exactly the scrollback once — never the queued chunk as well.
    expect(writes).toEqual([[97]]);
  });

  it("caps the queue for a hidden session instead of growing without bound", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    const hulling = termOf(0);
    hulling.write.mockClear();

    // 1 MB cap. Push two 768 KB chunks while hidden: together they exceed the
    // cap, so the oldest is dropped entirely and only the newest survives —
    // the queue must not hold 1.5 MB of output nobody has seen.
    const chunk = btoa("\x01".repeat(768 * 1024));
    fire("session-output", { id: "corral/hulling", data: chunk });
    fire("session-output", { id: "corral/hulling", data: chunk });
    await mgr.show("corral/hulling");

    // A queue bigger than REPLAY_BATCH_BYTES drains across animation frames,
    // so wait for it to finish before counting.
    await vi.waitFor(() => {
      const written = hulling.write.mock.calls.reduce(
        (n, c) => n + (c[0] as Uint8Array).length,
        0,
      );
      expect(written).toBe(768 * 1024);
    });
  });

  it("spreads a large deferred backlog across frames instead of one burst", async () => {
    // Returning to the Agent tab after a long background stretch must not push
    // the whole 1 MB through xterm in one synchronous loop (a visible hitch).
    // The replay is chunked across animation frames; each frame's write stays
    // within the batch budget.
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    const hulling = termOf(0);
    hulling.write.mockClear();

    // Small chunks (well under the 128 KB frame budget), enough of them to
    // total well over one frame's worth: the first frame must stop at the
    // budget, not drain the whole backlog.
    const chunk = btoa("\x01".repeat(16 * 1024));
    for (let i = 0; i < 24; i++) {
      fire("session-output", { id: "corral/hulling", data: chunk });
    }
    await mgr.show("corral/hulling");

    // 24 × 16 KB = 384 KB queued; one frame's budget is 128 KB, so the first
    // frame writes at most the batch budget — proving it's not one loop.
    const firstFrame = hulling.write.mock.calls.reduce(
      (n, c) => n + (c[0] as Uint8Array).length,
      0,
    );
    expect(firstFrame).toBeLessThanOrEqual(128 * 1024);

    await vi.waitFor(() =>
      expect(
        hulling.write.mock.calls.reduce(
          (n, c) => n + (c[0] as Uint8Array).length,
          0,
        ),
      ).toBe(24 * 16 * 1024),
    );
  });

  it("stops a batched replay and re-queues it if the pane is hidden mid-drain", async () => {
    // A big backlog drains over several frames; a tab/worktree switch (or
    // Settings opening) in that window clears `activeId` without disposing the
    // entry. The drain must stop rather than keep painting a hidden terminal,
    // and the remainder must replay when the pane is shown again.
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    const hulling = termOf(0);
    hulling.write.mockClear();

    const chunk = btoa("\x01".repeat(16 * 1024));
    for (let i = 0; i < 24; i++) {
      fire("session-output", { id: "corral/hulling", data: chunk });
    }
    await mgr.show("corral/hulling");
    // Hide immediately, before the queued rAF frames can run.
    mgr.hideAll();
    const afterFirstFrame = hulling.write.mock.calls.reduce(
      (n, c) => n + (c[0] as Uint8Array).length,
      0,
    );

    // Let every pending animation frame run; nothing more may be written while
    // hidden.
    await new Promise((r) => setTimeout(r, 50));
    expect(
      hulling.write.mock.calls.reduce(
        (n, c) => n + (c[0] as Uint8Array).length,
        0,
      ),
    ).toBe(afterFirstFrame);
    expect(afterFirstFrame).toBeLessThan(24 * 16 * 1024);

    // Returning to the pane drains the rest.
    await mgr.show("corral/hulling");
    await vi.waitFor(() =>
      expect(
        hulling.write.mock.calls.reduce(
          (n, c) => n + (c[0] as Uint8Array).length,
          0,
        ),
      ).toBe(24 * 16 * 1024),
    );
  });

  it("does not replay the queue while a re-show lands mid-attach", async () => {
    // A second `show()` for an entry whose `attach_session` is still pending
    // must not flush the queue: the attach's own scrollback is about to write
    // those same bytes, and replaying first duplicates them. Callers don't
    // await `show()`, so `TerminalHost` re-running it during the attach window
    // is reachable.
    let release: () => void = () => {};
    attachSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ info: {}, buffer: [97] }); // "a"
        }),
    );
    const mgr = new SessionManager({ container, fontSize: 13 });

    const first = mgr.show("corral/hulling");
    // Output and a re-show both arrive while the attach is still pending.
    fire("session-output", { id: "corral/hulling", data: "YQ==" });
    const second = mgr.show("corral/hulling");
    release();
    await Promise.all([first, second]);

    const hulling = termOf(0);
    const writes = hulling.write.mock.calls.map((c) =>
      Array.from(c[0] as Uint8Array),
    );
    // The scrollback once — the re-show must not have flushed the queued chunk.
    expect(writes).toEqual([[97]]);
  });

  it("queues the exit marker after the missed output for a hidden session", async () => {
    const mgr = new SessionManager({ container, fontSize: 13 });
    await mgr.show("corral/hulling");
    await mgr.show("corral/milking");
    const hulling = termOf(0);
    hulling.write.mockClear();

    // Output and then the exit both land while the pane is hidden.
    fire("session-output", { id: "corral/hulling", data: "aGk=" }); // "hi"
    fire("session-exit", { id: "corral/hulling", code: 0, killed: false });
    // Nothing written yet: both are parked in order.
    expect(hulling.write).not.toHaveBeenCalled();

    await mgr.show("corral/hulling");

    // Replayed in order: the output, then the exit marker — never the marker
    // first, which is what writing it directly to a hidden terminal did.
    const written = hulling.write.mock.calls
      .map((c) => new TextDecoder().decode(c[0] as Uint8Array))
      .join("");
    expect(written.indexOf("hi")).toBeLessThan(
      written.indexOf("[agent exited (0)]"),
    );
  });
});
