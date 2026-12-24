import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutputEntry } from "../lib/output-buffer";
import { reportPaneError } from "../lib/pane-errors";
import { stopRun } from "../lib/run";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { RunPanel } from "./RunPanel";
import styles from "./RunPanel.module.css";

const bytes = (...values: number[]) => Uint8Array.from(values);

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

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
    _core = {
      _renderService: {
        dimensions: { css: { cell: { width: 8, height: 16 } } },
      },
    };
    element: { parentElement: Element | null } | null = null;
    loadAddon(addon: {
      proposeDimensions?: unknown;
      activate?: (t: unknown) => void;
    }) {
      // Only the FitAddon stand-in needs the terminal reference; the other
      // addons are the real packages and would touch APIs this stand-in lacks.
      if (typeof addon.proposeDimensions === "function") {
        addon.activate?.(this);
      }
    }
    open(el: Element) {
      this.element = { parentElement: el };
    }
    write(data: Uint8Array) {
      writes.push(data);
    }
    dispose() {
      disposeMock();
    }
    reset() {
      resetMock();
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    refresh() {}
    attachCustomKeyEventHandler() {}
    unicode = { activeVersion: "6" };
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    private term: {
      element?: { parentElement: Element | null } | null;
      resize(cols: number, rows: number): void;
    } | null = null;
    activate(term: typeof this.term) {
      this.term = term;
    }
    proposeDimensions() {
      const el = this.term?.element?.parentElement as
        | HTMLElement
        | null
        | undefined;
      if (!el) return undefined;
      const width = Number.parseFloat(
        el.style.width || getComputedStyle(el).width,
      );
      const height = Number.parseFloat(
        el.style.height || getComputedStyle(el).height,
      );
      if (!width || !height) return undefined;
      return {
        cols: Math.max(2, Math.floor((width - 14) / 8)),
        rows: Math.max(1, Math.floor(height / 16)),
      };
    }
    fit() {
      const d = this.proposeDimensions();
      if (d) this.term?.resize(d.cols, d.rows);
    }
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

/** Makes `get_run_output` hang until the test answers it, so a probe can be
 * held in flight while other store writes land. */
let paused = false;

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(openUrl).mockReset();
  vi.mocked(openUrl).mockResolvedValue(undefined);
  writes.length = 0;
  disposeMock.mockClear();
  resetMock.mockClear();
  probeOnly = false;
  paused = false;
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

    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "pnpm dev",
      }),
    );
    expect(useStore.getState().run.get("corral/weeding")).toEqual({
      output: bytes(),
      running: true,
      exit_code: null,
    });
  });

  it("shows an empty-state placeholder before anything has run, and hides it once there's run state", () => {
    const { rerender } = render(<RunPanel wt={wt} />);
    expect(screen.getByText(/Nothing running yet/)).toBeInTheDocument();

    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: bytes(104), running: true, exit_code: null },
        ],
      ]),
    });
    rerender(<RunPanel wt={wt} />);
    expect(screen.queryByText(/Nothing running yet/)).not.toBeInTheDocument();
  });

  it("shows a Stop button only while running, and stops on click", async () => {
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: bytes(104), running: true, exit_code: null },
        ],
      ]),
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
    render(<RunPanel wt={wt} />);

    expect(
      screen.getByRole("button", { name: "Stop run" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Run" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));

    expect(invoke).toHaveBeenCalledWith("stop_run", { key: "corral/weeding" });
    // The Stop button lives inside the command `<form>`; it must stay
    // `type="button"`, or clicking it would submit the form and start a run.
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
  });

  describe("local dev-server URL", () => {
    const encoder = new TextEncoder();
    const asOutput = (text: string) => encoder.encode(text);
    const seedRun = (text: string, running = true) => {
      useStore.setState({
        run: new Map([
          [
            "corral/weeding",
            { output: asOutput(text), running, exit_code: null },
          ],
        ]),
      });
    };

    it("offers Open for a loopback URL the run printed, and opens it", async () => {
      seedRun("  ➜  Local:   http://localhost:5173/\n");
      render(<RunPanel wt={wt} />);

      const open = await screen.findByRole("button", {
        name: "Open localhost:5173",
      });
      fireEvent.click(open);
      await waitFor(() =>
        expect(openUrl).toHaveBeenCalledWith("http://localhost:5173/"),
      );
    });

    it("prefers the most recently printed URL when the banner lists several", async () => {
      seedRun(
        "  ➜  Local:   http://localhost:5173/\n  ➜  Network: use --host to expose\n  ➜  Local:   http://127.0.0.1:5174/\n",
      );
      render(<RunPanel wt={wt} />);

      expect(
        await screen.findByRole("button", { name: "Open 127.0.0.1:5174" }),
      ).toBeInTheDocument();
    });

    it("shows no Open button when the log has no local URL", () => {
      seedRun("compiled successfully\n");
      render(<RunPanel wt={wt} />);
      expect(screen.queryByRole("button", { name: /^Open / })).toBeNull();
    });

    it("re-scans the retained window after the buffer front-trims (dropped > 0)", async () => {
      // A run long enough to hit the 1 MB cap: `dropped` grows while the
      // window stays at the cap. The scan's cursor must follow the absolute
      // stream position (dropped + length), not the window length — a trim
      // moves the boundary the carried tail sat at.
      const pad = "x".repeat(200);
      const line = `${pad}\n`;
      seedRun(line.repeat(3), true);
      const { rerender } = render(<RunPanel wt={wt} />);
      expect(
        screen.queryByRole("button", { name: /^Open / }),
      ).not.toBeInTheDocument();

      // Same retained window length (trimmed), different start: the old
      // `line.repeat(3)` is gone, replaced by `line.repeat(3)` with a URL in
      // the middle, and `dropped` has advanced.
      const trimmed = `${line}Local: http://localhost:4321/\n${line}`;
      useStore.setState({
        run: new Map([
          [
            "corral/weeding",
            {
              output: asOutput(trimmed),
              dropped: 2048,
              running: true,
              exit_code: null,
            },
          ],
        ]),
      });
      rerender(<RunPanel wt={wt} />);
      expect(
        await screen.findByRole("button", { name: "Open localhost:4321" }),
      ).toBeInTheDocument();
    });

    it("drops the button when a fresh run replaces the old buffer", async () => {
      seedRun("Local: http://localhost:5173/\n");
      const { rerender } = render(<RunPanel wt={wt} />);
      expect(
        await screen.findByRole("button", { name: "Open localhost:5173" }),
      ).toBeInTheDocument();

      // A fresh start replaces the retained buffer with an empty one, then
      // new output arrives without a URL.
      useStore.setState({
        run: new Map([
          [
            "corral/weeding",
            {
              output: asOutput("starting…\n"),
              running: true,
              exit_code: null,
            },
          ],
        ]),
      });
      rerender(<RunPanel wt={wt} />);
      expect(screen.queryByRole("button", { name: /^Open / })).toBeNull();
    });
  });

  it("starts a run on Enter in the command box", async () => {
    // Unique to this test: Enter submits a `start_run` carrying exactly the
    // prefilled command.
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("pnpm dev")
        : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);
    const input = screen.getByPlaceholderText("e.g. pnpm dev");
    await waitFor(() => expect(input).toHaveValue("pnpm dev"));

    // Real Enter, via user-event: jsdom doesn't implement implicit form
    // submission, but user-event synthesizes the browser's submit for a
    // single-input form, so this covers the actual `onSubmit` wiring.
    await userEvent.type(input, "{Enter}");

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "pnpm dev",
      }),
    );
  });

  it("does nothing on Enter when the command is blank", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("")
        : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);
    const input = screen.getByPlaceholderText("e.g. pnpm dev");
    // Let the mount-time prefill settle first, so the override below can't be
    // overwritten by it after the submit.
    await act(async () => {});
    fireEvent.change(input, { target: { value: "   " } });
    expect(input).toHaveValue("   ");

    await userEvent.type(input, "{Enter}");
    await act(async () => {});

    // Same no-op as pressing ▶ while it's disabled: no error toast, no start.
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
  });

  it("runs a multi-line command, keeping its line breaks (DEV-74)", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("")
        : Promise.resolve(undefined),
    );
    render(<RunPanel wt={wt} />);
    const box = screen.getByPlaceholderText("e.g. pnpm dev");
    // Shift+Enter is the newline; a bare Enter still submits.
    await userEvent.click(box);
    await userEvent.keyboard("just install &&{Shift>}{Enter}{/Shift}just dev");
    expect(box).toHaveValue("just install &&\njust dev");

    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "just install &&\njust dev",
      }),
    );
  });

  it("moves focus to the log on Escape instead of blurring to body", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("pnpm dev")
        : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);
    const box = screen.getByPlaceholderText("e.g. pnpm dev");
    await waitFor(() => expect(box).toHaveValue("pnpm dev"));
    await userEvent.click(box);
    expect(box).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    // The log, not `<body>`: a bare blur loses the caret and leaves keyboard
    // navigation starting from nothing.
    expect(screen.getByLabelText("Run log")).toHaveFocus();
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
  });

  it("writes retained output into the terminal", async () => {
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: bytes(104, 105), running: false, exit_code: 0 },
        ],
      ]),
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
    render(<RunPanel wt={wt} />);

    await waitFor(() => expect(writtenText()).toBe("hi"));
  });

  it("says a clean exit finished, beside the command that ran", async () => {
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: bytes(104), running: false, exit_code: 0 },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("pnpm dev")
        : Promise.resolve(undefined),
    );
    const { container } = render(<RunPanel wt={wt} />);
    await waitFor(() =>
      expect(container.querySelector(".pane-state")).toHaveTextContent(
        "Finished · pnpm dev",
      ),
    );
    expect(container.querySelector(".pane-state")).toHaveAttribute(
      "data-tone",
      "ok",
    );
  });

  it("shows the exit code once stopped", () => {
    useStore.setState({
      run: new Map([
        ["corral/weeding", { output: bytes(), running: false, exit_code: 1 }],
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
          {
            output: bytes(...output),
            dropped: 0,
            running: false,
            exit_code: null,
          },
        ],
      ]),
    });
  }

  it("shows a failed start in the pane, and retries the same command", async () => {
    useStore.setState({ selectedId: "corral/weeding", activeTab: "run" });
    let fail = true;
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "resolve_run_command"
        ? Promise.resolve("pnpm dev")
        : cmd === "start_run" && fail
          ? Promise.reject(new Error("boom"))
          : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);
    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("Run didn't start");
    expect(screen.getByText("Didn't start")).toBeInTheDocument();
    // In view, so no toast on top of it.
    expect(useStore.getState().toasts).toEqual([]);

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(
      vi.mocked(invoke).mock.calls.filter(([c]) => c === "start_run"),
    ).toEqual([
      [
        "start_run",
        { project: "corral", feature: "weeding", command: "pnpm dev" },
      ],
      [
        "start_run",
        { project: "corral", feature: "weeding", command: "pnpm dev" },
      ],
    ]);
  });

  it("toasts a failure in a Run pane that isn't on screen, with a way back", async () => {
    useStore.setState({ selectedId: "corral/weeding", activeTab: "agent" });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "stop_run"
        ? Promise.reject(new Error("busy"))
        : Promise.resolve(null),
    );
    await stopRun("corral/weeding");
    const [toast] = useStore.getState().toasts;
    expect(toast).toMatchObject({
      title: "Run didn't stop",
      subject: "corral/weeding",
      output: "busy",
    });
    expect(
      useStore.getState().paneErrors.get("corral/weeding")?.run,
    ).toMatchObject({
      title: "Run didn't stop",
      retry: "stop",
    });
    toast.action?.run();
    expect(useStore.getState().activeTab).toBe("run");
  });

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

    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    await waitFor(() =>
      expect(useStore.getState().toasts).toEqual([
        expect.objectContaining({
          title: "Run didn't start",
          output: "boom",
        }),
      ]),
    );
    expect(useStore.getState().run.get("corral/weeding")).toEqual({
      output: bytes(),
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

    fireEvent.click(screen.getByRole("button", { name: "Run" }));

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
          { output: bytes(104), dropped: 0, running: false, exit_code: 3 },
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
    const runButton = await screen.findByRole("button", { name: "Run" });
    await waitFor(() => expect(runButton).toBeEnabled());
    await waitFor(() => {
      const e = useStore.getState().run.get("corral/weeding");
      expect(e?.running).toBe(false);
      expect(Array.from(e?.output ?? [])).toEqual([104]);
    });
    fireEvent.click(runButton);

    // The probe's snapshot says a run is live, so Start is withheld: sending
    // `start_run` would just hit the backend's "already running". The running
    // snapshot's *bytes* are not merged into the store — that path was
    // removed (see `reconcileReattach`), and those bytes arrive as live
    // `run-output` events anyway.
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("get_run_output", {
        key: "corral/weeding",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
    expect(
      Array.from(useStore.getState().run.get("corral/weeding")?.output ?? []),
    ).toEqual([104]);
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

    fireEvent.click(screen.getByRole("button", { name: "Run" }));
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
    expect(entry?.output.length).toBe(0);
  });

  it("leaves the log alone when the probe finds a live run", async () => {
    // The store finished a run and the terminal has replayed it. A probe that
    // finds a *live* backend run must not rewrite the store's entry: the
    // snapshot's bytes are a differently-trimmed window of the same stream,
    // and merging them was removed for printing stretches twice. What the
    // terminal already shows stays as it is.
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: bytes(104), dropped: 0, running: false, exit_code: 0 },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("pnpm dev");
      if (cmd === "get_run_output" && probeOnly) {
        return Promise.resolve({
          output: "aGkh",
          running: true,
          exit_code: null,
          has_output: true,
        });
      }
      return Promise.resolve(null);
    });
    probeOnly = true;
    render(<RunPanel wt={wt} />);
    await waitFor(() => expect(writtenText()).toBe("h"));
    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      Array.from(useStore.getState().run.get("corral/weeding")?.output ?? []),
    ).toEqual([104]);
    expect(writtenText()).toBe("h");
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
  });

  it("starts when the store reports running but the backend has no process", async () => {
    // A missed `run-exit` leaves a stale `running: true` with a backend that
    // has nothing registered (app restart); the probe's `null` must not block
    // Start forever.
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: bytes(), dropped: 0, running: true, exit_code: null },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("pnpm dev");
      if (cmd === "get_run_output") return Promise.resolve(null);
      if (cmd === "start_run") return Promise.resolve(undefined);
      return Promise.resolve(null);
    });
    render(<RunPanel wt={wt} />);
    // The mount fetch settles the stale entry to exited-without-code.
    const runButton = await screen.findByRole("button", { name: "Run" });
    await waitFor(() =>
      expect(screen.getByText("Exited, outcome unknown")).toBeInTheDocument(),
    );
    fireEvent.click(runButton);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("start_run", {
        project: "corral",
        feature: "weeding",
        command: "pnpm dev",
      }),
    );
  });

  it("trusts a run-output that proved a run live over a superseded snapshot", async () => {
    // Ordering that the identity check exists for: the probe is issued while
    // the store's only entry is old and finished, another window starts a run,
    // its `-output` lands first (so the store now holds a live entry), and the
    // probe's finished snapshot resolves last. The snapshot must not veto the
    // run the store just saw streaming — that would leave Start looking dead.
    let answerProbe: () => void = () => {};
    let probeIssued = false;
    // The mount fetch resolves `null` immediately; only the click's probe
    // (which never settles until `answerProbe`) can be answered with the
    // finished snapshot.
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("pnpm dev");
      if (cmd === "get_run_output" && paused) {
        probeIssued = true;
        return new Promise((resolve) => {
          answerProbe = () =>
            resolve({
              output: "aGk=",
              running: false,
              exit_code: 0,
              has_output: true,
            });
        });
      }
      if (cmd === "get_run_output") return Promise.resolve(null);
      return Promise.resolve(null);
    });
    render(<RunPanel wt={wt} />);
    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );

    paused = true;
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    // The probe is in flight (its promise is the only unsettled `invoke`)
    // while the other window's first chunk reaches the store.
    await waitFor(() => expect(probeIssued).toBe(true));
    await act(async () => {
      const run = new Map(useStore.getState().run);
      // A real `-output` event for a run started in another window.
      const entry: OutputEntry = {
        output: bytes(120),
        dropped: 0,
        running: true,
        exit_code: null,
      };
      run.set("corral/weeding", entry);
      useStore.setState({ run });
    });
    await act(async () => {
      answerProbe();
    });

    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
    expect(useStore.getState().run.get("corral/weeding")?.running).toBe(true);
  });

  it("keeps a -output that lands while the probe is in flight", async () => {
    // A run started elsewhere begins streaming during the probe. Its bytes
    // must survive the probe's older snapshot: installing that snapshot over
    // them would drop them from the store, and the terminal — already caught
    // up with what it had written — would never see them again.
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: bytes(104), dropped: 0, running: false, exit_code: 0 },
        ],
      ]),
    });
    let answerProbe: () => void = () => {};
    let probeIssued = false;
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("pnpm dev");
      if (cmd === "get_run_output" && paused) {
        probeIssued = true;
        return new Promise((resolve) => {
          answerProbe = () =>
            resolve({
              output: "aA==",
              running: true,
              exit_code: null,
              has_output: true,
            });
        });
      }
      return Promise.resolve(null);
    });
    render(<RunPanel wt={wt} />);
    // Wait for both mount-time fetches: the reattach write AND the detached
    // command prefill from `resolve_run_command`. The prefill's map update
    // re-renders asynchronously (React 19 schedules it from the resolved
    // promise), so waiting only for "h" can leave the component's `command`
    // still empty (or stale) when the click lands — making Start a no-op and
    // the probe never issue. Waiting for the prefill closes that window.
    await waitFor(() => expect(writtenText()).toBe("h"));
    await waitFor(() =>
      expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
        "pnpm dev",
      ),
    );

    paused = true;
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(probeIssued).toBe(true));
    await act(async () => {
      const run = new Map(useStore.getState().run);
      const entry: OutputEntry = {
        output: bytes(104, 105),
        dropped: 0,
        running: true,
        exit_code: null,
      };
      run.set("corral/weeding", entry);
      useStore.setState({ run });
    });
    await act(async () => {
      answerProbe();
    });

    await waitFor(() => expect(writtenText()).toBe("hi"));
    expect(
      Array.from(useStore.getState().run.get("corral/weeding")?.output ?? []),
    ).toEqual([104, 105]);
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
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

    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    await waitFor(() =>
      expect(useStore.getState().toasts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            title: "Run didn't start",
            detail: "Couldn't tell whether a run is already going.",
            output: "boom",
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
          { output: bytes(), dropped: 0, running: true, exit_code: null },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_run_output" ? Promise.resolve(null) : Promise.resolve(null),
    );
    render(<RunPanel wt={wt} />);

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Stop run" }),
      ).not.toBeInTheDocument(),
    );
    expect(useStore.getState().run.get("corral/weeding")).toEqual({
      output: bytes(),
      dropped: 0,
      running: false,
      exit_code: null,
    });
  });

  it("keeps the recipe list out of the log while it covers it", async () => {
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("");
      if (cmd === "list_run_targets") {
        return Promise.resolve({
          source: "just",
          targets: [
            {
              label: "dev",
              command: "just dev",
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
    // A sibling of the log, not inside it: the log's panning stays on the
    // log, and the covered log is inert.
    const log = document.querySelector('[aria-label="Run log"]');
    expect(log).not.toBeNull();
    expect(log?.contains(dev)).toBe(false);
    expect(log).toHaveAttribute("inert");
  });

  it("shows a failed output load instead of the recipes covering it", async () => {
    useStore.setState({ selectedId: "corral/weeding", activeTab: "run" });
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "resolve_run_command") return Promise.resolve("");
      if (cmd === "get_run_output") return Promise.reject(new Error("gone"));
      if (cmd === "list_run_targets") {
        return Promise.resolve({
          source: "just",
          targets: [
            {
              label: "dev",
              command: "just dev",
              doc: null,
              required_params: [],
            },
          ],
        });
      }
      return Promise.resolve(undefined);
    });
    render(<RunPanel wt={wt} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Run output didn't load",
    );
    // Targets still load, as the chip row, not the full-pane list.
    await screen.findByRole("button", { name: "dev" });
    expect(screen.queryByText(/Recipes from/)).toBeNull();
    expect(screen.queryByText(/Nothing running yet/)).toBeNull();
  });

  it("clears the pane's error when a stop from anywhere succeeds", async () => {
    useStore.setState({ selectedId: "corral/weeding", activeTab: "agent" });
    reportPaneError("run", "corral/weeding", {
      title: "Run didn't start",
      retry: "start",
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
    await stopRun("corral/weeding");
    expect(useStore.getState().paneErrors.has("corral/weeding")).toBe(false);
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

    // Before anything has run, the recipes are the pane: each with what it
    // does, and a recipe with no doc shows its command.
    const dev = await screen.findByRole("button", { name: "dev" });
    expect(screen.getByRole("button", { name: "test" })).toBeInTheDocument();
    expect(screen.getByText("just")).toBeInTheDocument();
    expect(dev).toHaveTextContent("start the dev server");
    expect(screen.getByRole("button", { name: "test" })).toHaveTextContent(
      "just test",
    );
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
    // Once a run exists the recipes shrink to buttons over the log; the one
    // just run is highlighted, and its tooltip names the command.
    const chip = await screen.findByRole("button", { name: "dev" });
    expect(chip).toHaveClass(styles.selected);
    fireEvent.mouseEnter(chip.parentElement as Element);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "just dev · start the dev server",
    );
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
    expect(build).toHaveTextContent("tsc && vite build");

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
    expect(deploy).toHaveTextContent("needs env");

    fireEvent.click(deploy);

    expect(screen.getByPlaceholderText("e.g. pnpm dev")).toHaveValue(
      "just deploy ",
    );
    expect(invoke).not.toHaveBeenCalledWith("start_run", expect.anything());
  });

  it("disables targets while a run is in progress", async () => {
    useStore.setState({
      run: new Map([
        [
          "corral/weeding",
          { output: bytes(104), running: true, exit_code: null },
        ],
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
        [
          "corral/weeding",
          { output: bytes(104), running: true, exit_code: null },
        ],
      ]),
    });
    const triggerResize = captureResizeObserver();
    render(<RunPanel wt={wt} />);
    const el = screen.getByTestId("run-terminal");
    // The layout measures the pane (the log's scrolling box) and fits the
    // terminal box to its height; jsdom has no layout, so stand both in.
    const scroller = el.parentElement as HTMLElement;
    Object.defineProperty(scroller, "clientWidth", {
      value: 640,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      value: 400,
      configurable: true,
    });
    vi.mocked(invoke).mockClear();

    triggerResize();

    // 640px pane, no padding in jsdom, 8px cells, 14px gutter -> 78 cols;
    // 400px tall, 16px rows -> 25 rows.
    expect(invoke).toHaveBeenCalledWith("resize_run", {
      key: "corral/weeding",
      rows: 25,
      cols: 78,
    });
  });

  it("widens the terminal to a line longer than the pane instead of wrapping it", () => {
    // 120 'x's: wider than the 640px pane's 78 columns.
    const long = Uint8Array.from(
      "x"
        .repeat(120)
        .split("")
        .map((c) => c.charCodeAt(0)),
    );
    useStore.setState({
      run: new Map([
        ["corral/weeding", { output: long, running: true, exit_code: null }],
      ]),
    });
    render(<RunPanel wt={wt} />);
    const el = screen.getByTestId("run-terminal");
    const scroller = el.parentElement as HTMLElement;
    Object.defineProperty(scroller, "clientWidth", {
      value: 640,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      value: 400,
      configurable: true,
    });
    vi.mocked(invoke).mockClear();

    // Let the write effect run its layout pass (a fresh store entry is a
    // fresh render, like the next output chunk would be).
    act(() => {
      useStore.setState((s) => ({
        run: new Map(s.run).set("corral/weeding", {
          output: new Uint8Array(long),
          running: true,
          exit_code: null,
        }),
      }));
    });

    // Natural width for 120 columns: 120 * 8 + 14 + 1 = 975px of content
    // width — wider than the pane, so the scroller gets a scroll extent.
    expect(el.style.width).toBe("975px");
    expect(invoke).toHaveBeenCalledWith("resize_run", {
      key: "corral/weeding",
      rows: 25,
      cols: 120,
    });
  });

  it("refits and resizes the run PTY when the terminal font changes", () => {
    captureResizeObserver();
    render(<RunPanel wt={wt} />);
    const el = screen.getByTestId("run-terminal");
    const scroller = el.parentElement as HTMLElement;
    Object.defineProperty(scroller, "clientWidth", {
      value: 640,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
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
      rows: 25,
      cols: 78,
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
