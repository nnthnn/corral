import { invoke } from "@tauri-apps/api/core";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { RunPanel } from "./RunPanel";
import styles from "./RunPanel.module.css";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

// jsdom has no real layout/canvas, so xterm.js can't render meaningfully in
// tests — mock it and assert against what was written rather than rendered
// DOM text.
const { writes, disposeMock, resetMock } = vi.hoisted(() => ({
  writes: [] as Uint8Array[],
  disposeMock: vi.fn(),
  resetMock: vi.fn(),
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    rows = 24;
    cols = 80;
    options = { fontFamily: "", fontSize: 13 };
    loadAddon() {}
    open() {}
    write(data: Uint8Array) {
      writes.push(data);
    }
    dispose() {
      disposeMock();
    }
    reset() {
      resetMock();
    }
    attachCustomKeyEventHandler() {}
    unicode = { activeVersion: "6" };
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));

const wt: Worktree = {
  project: "corral",
  feature: "weeding",
  slug: "weeding",
  branch: "feat/weeding",
  path: "/path",
  status: null,
  has_resumable_session: false,
  note: "",
};

function writtenText(): string {
  return new TextDecoder().decode(
    new Uint8Array(writes.flatMap((chunk) => Array.from(chunk))),
  );
}

/** Lets a test make the mount-time reattach fetch a no-op while the click's
 * staleness probe answers differently, without counting invocations. */
let probeOnly = false;

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
  writes.length = 0;
  disposeMock.mockClear();
  resetMock.mockClear();
  probeOnly = false;
});

describe("RunPanel", () => {
  it("prefills the command input from resolve_run_command on first view", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("pnpm dev")
        : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);

    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );
  });

  it("doesn't overwrite a command the user typed while detection was in flight", async () => {
    let resolveCommand: (value: string) => void = () => {};
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? new Promise<string>((resolve) => {
            resolveCommand = resolve;
          })
        : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);

    const input = screen.getByPlaceholderText("e.g. pnpm dev");
    fireEvent.change(input, { target: { value: "pnpm start" } });
    await act(async () => {
      resolveCommand("pnpm dev");
    });

    expect(input).toHaveValue("pnpm start");
  });

  it("starts a run, optimistically resetting output/running state", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("pnpm dev")
        : cmd === "start_run"
          ? Promise.resolve(undefined)
          : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);
    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );

    fireEvent.click(screen.getByTitle("Run"));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "pnpm dev",
      }),
    );
    expect(useStore.getState().run.get("corral/weeding")).toEqual({
      output: [],
      running: true,
      exit_code: null,
    });
  });

  it("shows an empty-state placeholder before anything has run, and hides it once there's run state", () => {
    const { rerender } = render(<RunPanel wt={wt} />);
    expect(screen.getByText(/Nothing running yet/)).toBeInTheDocument();

    useStore.setState({
      run: new Map([
        ["corral/weeding", { output: [104], running: true, exit_code: null }],
      ]),
    });
    rerender(<RunPanel wt={wt} />);
    expect(screen.queryByText(/Nothing running yet/)).not.toBeInTheDocument();
  });

  it("shows a Stop button only while running, and stops on click", async () => {
    useStore.setState({
      run: new Map([
        ["corral/weeding", { output: [104], running: true, exit_code: null }],
      ]),
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
    render(<RunPanel wt={wt} />);

    expect(screen.getByTitle("Stop run")).toBeInTheDocument();
    expect(screen.queryByTitle("Run")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Stop run"));

    expect(invoke).toHaveBeenCalledWith("stop_run", { key: "corral/weeding" });
  });

  it("writes retained output into the terminal", async () => {
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: [104, 105], running: false, exit_code: 0 },
        ],
      ]),
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
    render(<RunPanel wt={wt} />);

    await waitFor(() => expect(writtenText()).toBe("hi"));
  });

  it("shows the exit code once stopped", () => {
    useStore.setState({
      run: new Map([
        ["corral/weeding", { output: [], running: false, exit_code: 1 }],
      ]),
    });
    render(<RunPanel wt={wt} />);

    expect(screen.getByText("Exited (code 1)")).toBeInTheDocument();
  });

  /** A store entry from a previous run that finished without a code — the
   * state the reattach guard refetches (Run is offered while not running). */
  function seedFinishedEntry(output: number[]) {
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output, dropped: 0, running: false, exit_code: null },
        ],
      ]),
    });
  }

  it("shows an error toast when starting fails", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("pnpm dev")
        : cmd === "start_run"
          ? Promise.reject(new Error("boom"))
          : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);
    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );

    fireEvent.click(screen.getByTitle("Run"));

    await waitFor(() =>
      expect(useStore.getState().toasts).toEqual([
        expect.objectContaining({
          message: "Run wouldn't start: Error: boom",
        }),
      ]),
    );
    expect(useStore.getState().run.get("corral/weeding")).toEqual({
      output: [],
      running: false,
      exit_code: null,
    });
  });

  it("starts a new run when the store is stale and the backend has none", async () => {
    seedFinishedEntry([104]);
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("pnpm dev");
      if (cmd === "get_run_output") return Promise.resolve(null);
      if (cmd === "start_run") return Promise.resolve(undefined);
      return Promise.resolve(null);
    });
    render(<RunPanel wt={wt} />);
    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );

    fireEvent.click(screen.getByTitle("Run"));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "pnpm dev",
      }),
    );
  });

  it("doesn't start over a run the backend still has alive", async () => {
    // Started from another window while this one's listener missed the exit:
    // the store looks finished (and has seen one byte of it), the backend has
    // the live run.
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: [104], dropped: 0, running: false, exit_code: 3 },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("pnpm dev");
      if (cmd === "get_run_output" && probeOnly) {
        // `"aGk="` is "hi": the backend's snapshot output is base64.
        return Promise.resolve({
          output: "aGk=",
          running: true,
          exit_code: null,
          has_output: true,
        });
      }
      if (cmd === "get_run_output") return Promise.resolve(null);
      return Promise.resolve(null);
    });
    probeOnly = true;
    render(<RunPanel wt={wt} />);
    // The mount-time reattach fetch sees `null` (its snapshot is gone) and
    // settles the entry it was asked about; the click's probe is the one that
    // finds the live run. Let that first answer land before clicking, so the
    // probe is the snapshot under test.
    const runButton = await screen.findByTitle("Run");
    await waitFor(() => {
      const e = useStore.getState().run.get("corral/weeding");
      expect(e?.running).toBe(false);
      expect(e?.output).toEqual([104]);
    });
    fireEvent.click(runButton);

    // The probe's snapshot is merged over the finished entry — its one new
    // byte appended, not its whole buffer copied in — and `start_run` is
    // never sent.
    await waitFor(() => {
      const entry = useStore.getState().run.get("corral/weeding");
      expect(entry?.running).toBe(true);
      expect(entry?.output).toEqual([104, 105]);
    });
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
  });

  it("never lets a reattach answer settle a run started while it was in flight", async () => {
    // The mount-time fetch is issued for "no entry", then Start lands and
    // seeds the new run before the backend answers `null` (it read its
    // snapshot before `start_run` registered the process). Applying that
    // answer would mark the live run exited.
    let answerMountFetch: () => void = () => {};
    let mountFetchIssued = false;
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("pnpm dev");
      if (cmd === "get_run_output" && !mountFetchIssued) {
        mountFetchIssued = true;
        return new Promise((resolve) => {
          answerMountFetch = () => resolve(null);
        });
      }
      if (cmd === "get_run_output") return Promise.resolve(null);
      if (cmd === "start_run") return Promise.resolve(undefined);
      return Promise.resolve(null);
    });
    render(<RunPanel wt={wt} />);
    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );

    fireEvent.click(screen.getByTitle("Run"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "pnpm dev",
      }),
    );

    await act(async () => {
      answerMountFetch();
    });
    const entry = useStore.getState().run.get("corral/weeding");
    expect(entry?.running).toBe(true);
    expect(entry?.output).toEqual([]);
  });

  it("reports a failed liveness probe instead of starting anyway", async () => {
    // Starts clean, so the mount-time reattach fetch is a no-op; only the
    // click's probe can fail here.
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("pnpm dev");
      if (cmd === "get_run_output" && probeOnly) {
        return Promise.reject(new Error("boom"));
      }
      if (cmd === "get_run_output") return Promise.resolve(null);
      return Promise.resolve(null);
    });
    probeOnly = true;
    render(<RunPanel wt={wt} />);
    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );

    fireEvent.click(screen.getByTitle("Run"));

    await waitFor(() =>
      expect(useStore.getState().toasts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: "Couldn't check the current run: Error: boom",
          }),
        ]),
      ),
    );
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
  });

  it("settles a running entry the backend has no process for, with no output", async () => {
    // Started, then the panel remounted before the first chunk; the backend's
    // snapshot is gone. Nothing else would clear `running`, leaving a Stop
    // button for a process that doesn't exist.
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: [], dropped: 0, running: true, exit_code: null },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_run_output" ? Promise.resolve(null) : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);

    await waitFor(() =>
      expect(screen.queryByTitle("Stop run")).not.toBeInTheDocument(),
    );
    expect(useStore.getState().run.get("corral/weeding")).toEqual({
      output: [],
      dropped: 0,
      running: false,
      exit_code: null,
    });
  });

  it("lists run targets and runs one on click", async () => {
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("");
      if (cmd === "list_run_targets") {
        return Promise.resolve({
          source: "just",
          targets: [
            {
              label: "dev",
              command: "just dev",
              doc: "start the dev server",
              required_params: [],
            },
            {
              label: "test",
              command: "just test",
              doc: null,
              required_params: [],
            },
          ],
        });
      }
      return Promise.resolve(undefined);
    });
    render(<RunPanel wt={wt} />);

    const dev = await screen.findByRole("button", { name: "dev" });
    expect(screen.getByRole("button", { name: "test" })).toBeInTheDocument();
    expect(screen.getByText("just")).toBeInTheDocument();
    expect(dev).toHaveAttribute("title", "just dev — start the dev server");
    expect(dev).not.toHaveClass(styles.selected);

    fireEvent.click(dev);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "just dev",
      }),
    );
    expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
      "just dev",
    );
    expect(dev).toHaveClass(styles.selected);
  });

  it("runs package.json scripts through the detected package manager", async () => {
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("");
      if (cmd === "list_run_targets") {
        return Promise.resolve({
          source: "pnpm",
          targets: [
            {
              label: "build",
              command: "pnpm run build",
              doc: "tsc && vite build",
              required_params: [],
            },
          ],
        });
      }
      return Promise.resolve(undefined);
    });
    render(<RunPanel wt={wt} />);

    const build = await screen.findByRole("button", { name: "build" });
    expect(screen.getByText("pnpm")).toBeInTheDocument();
    expect(build).toHaveAttribute(
      "title",
      "pnpm run build — tsc && vite build",
    );

    fireEvent.click(build);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "pnpm run build",
      }),
    );
    expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
      "pnpm run build",
    );
  });

  it("moves the highlight to the most recently clicked target", async () => {
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("");
      if (cmd === "list_run_targets") {
        return Promise.resolve({
          source: "just",
          targets: [
            {
              label: "deploy",
              command: "just deploy",
              doc: null,
              required_params: ["env"],
            },
            {
              label: "release",
              command: "just release",
              doc: null,
              required_params: ["version"],
            },
          ],
        });
      }
      return Promise.resolve(undefined);
    });
    render(<RunPanel wt={wt} />);

    const deploy = await screen.findByRole("button", { name: "deploy" });
    const release = screen.getByRole("button", { name: "release" });

    fireEvent.click(deploy);
    expect(deploy).toHaveClass(styles.selected);
    expect(release).not.toHaveClass(styles.selected);

    fireEvent.click(release);
    expect(release).toHaveClass(styles.selected);
    expect(deploy).not.toHaveClass(styles.selected);
  });

  it("prefills instead of running a target that needs parameters", async () => {
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("");
      if (cmd === "list_run_targets") {
        return Promise.resolve({
          source: "just",
          targets: [
            {
              label: "deploy",
              command: "just deploy",
              doc: null,
              required_params: ["env"],
            },
          ],
        });
      }
      return Promise.resolve(undefined);
    });
    render(<RunPanel wt={wt} />);

    const deploy = await screen.findByRole("button", { name: "deploy" });
    expect(deploy).toHaveAttribute("title", "just deploy — needs: env");

    fireEvent.click(deploy);

    expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
      "just deploy ",
    );
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
  });

  it("disables targets while a run is in progress", async () => {
    useStore.setState({
      run: new Map([
        ["corral/weeding", { output: [104], running: true, exit_code: null }],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "list_run_targets"
        ? Promise.resolve({
            source: "just",
            targets: [
              {
                label: "dev",
                command: "just dev",
                doc: null,
                required_params: [],
              },
            ],
          })
        : Promise.resolve(undefined),
    );
    render(<RunPanel wt={wt} />);

    expect(await screen.findByRole("button", { name: "dev" })).toBeDisabled();
  });
});

describe("RunPanel terminal refit", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  /** Install a ResizeObserver stub that captures its callback, so a test can
   * simulate the container's box changing (jsdom never lays out). */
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

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("resizes the run PTY when its container box changes", () => {
    useStore.setState({
      run: new Map([
        ["corral/weeding", { output: [104], running: true, exit_code: null }],
      ]),
    });
    const triggerResize = captureResizeObserver();
    render(<RunPanel wt={wt} />);
    const el = screen.getByTestId("run-terminal");
    Object.defineProperty(el, "clientWidth", {
      value: 640,
      configurable: true,
    });
    Object.defineProperty(el, "clientHeight", {
      value: 400,
      configurable: true,
    });
    vi.mocked(invoke).mockClear();

    triggerResize();

    expect(invoke).toHaveBeenCalledWith("resize_run", {
      key: "corral/weeding",
      rows: 24,
      cols: 80,
    });
  });

  it("refits and resizes the run PTY when the terminal font changes", () => {
    captureResizeObserver();
    render(<RunPanel wt={wt} />);
    const el = screen.getByTestId("run-terminal");
    Object.defineProperty(el, "clientWidth", {
      value: 640,
      configurable: true,
    });
    Object.defineProperty(el, "clientHeight", {
      value: 400,
      configurable: true,
    });
    vi.mocked(invoke).mockClear();

    // xterm re-measures and repaints itself on the option change; the panel
    // still has to re-fit and tell the Run PTY its new rows/cols, since the
    // ResizeObserver only fires on box-size changes.
    act(() => {
      useStore.setState((s) => ({
        settings: {
          ...s.settings,
          terminal_font_family: "Hack Nerd Font Mono",
        },
      }));
    });

    expect(invoke).toHaveBeenCalledWith("resize_run", {
      key: "corral/weeding",
      rows: 24,
      cols: 80,
    });
  });

  it("does not resize the run PTY while the panel measures zero", () => {
    const triggerResize = captureResizeObserver();
    render(<RunPanel wt={wt} />);
    vi.mocked(invoke).mockClear();

    // clientWidth/clientHeight stay 0 (jsdom default) — the hidden-tab case.
    triggerResize();

    expect(invoke).not.toHaveBeenCalledWith("resize_run", expect.anything());
  });
});
