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
import { ProvisionPanel } from "./ProvisionPanel";

const bytes = (...values: number[]) => Uint8Array.from(values);

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

// jsdom has no real layout/canvas, so xterm.js can't render meaningfully in
// tests — mock it and assert against what was written/reset rather than
// rendered DOM text.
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
  has_setup_command: true,
};

function writtenText(): string {
  return new TextDecoder().decode(
    new Uint8Array(writes.flatMap((chunk) => Array.from(chunk))),
  );
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
  writes.length = 0;
  disposeMock.mockClear();
  resetMock.mockClear();
});

describe("ProvisionPanel", () => {
  it("explains when the project has no setup command configured", () => {
    render(<ProvisionPanel wt={{ ...wt, has_setup_command: false }} />);
    expect(screen.getByText("No setup command configured")).toBeInTheDocument();
    expect(
      screen.getByText(/No setup command configured for corral/),
    ).toBeInTheDocument();
    // Nothing to run: the one action is to add a command.
    expect(screen.queryByRole("button", { name: "Run setup" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add setup command" }));
    expect(useStore.getState().projectSettingsTarget).toBe("corral");
  });

  it("shows a 'hasn't run' empty state with a usable Re-run before any output", () => {
    render(<ProvisionPanel wt={wt} />);
    expect(screen.getByText("Setup hasn't run")).toBeInTheDocument();
    expect(screen.getByText(/No setup output yet/)).toBeInTheDocument();
    // Never run: "Run setup", and nothing called "again" yet.
    expect(screen.getByRole("button", { name: "Run setup" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
  });

  it("reattaches retained backend output on mount", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_provision_output"
        ? Promise.resolve({
            output: "aGk=",
            running: false,
            exit_code: 0,
            has_output: true,
          })
        : Promise.resolve(undefined),
    );
    render(<ProvisionPanel wt={wt} />);
    await waitFor(() =>
      expect(screen.getByText("Setup finished")).toBeInTheDocument(),
    );
    expect(writtenText()).toBe("hi");
  });

  it("shows running output, written into the terminal", () => {
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104, 105), running: true, exit_code: null },
        ],
      ]),
    });
    render(<ProvisionPanel wt={wt} />);
    expect(screen.getByText("Running setup…")).toBeInTheDocument();
    expect(screen.getByTestId("provision-terminal")).toBeInTheDocument();
    expect(writtenText()).toBe("hi");
  });

  it("keeps the terminal visible once setup finishes successfully", () => {
    // The old docked panel collapsed to a one-line strip on success; the tab
    // now always shows the log, so the finished run stays readable.
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104, 105), running: false, exit_code: 0 },
        ],
      ]),
    });
    render(<ProvisionPanel wt={wt} />);
    expect(screen.getByText("Setup finished")).toBeInTheDocument();
    expect(screen.getByTestId("provision-terminal")).toBeInTheDocument();
    expect(screen.queryByText(/No setup output yet/)).not.toBeInTheDocument();
  });

  it("names the setup command in its toolbar", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_project_settings"
        ? Promise.resolve({ setup_command: "pnpm install", copy_globs: [] })
        : Promise.resolve(undefined),
    );
    const { container } = render(<ProvisionPanel wt={wt} />);
    await waitFor(() =>
      expect(container.querySelector(".pane-state")).toHaveTextContent(
        "Setup hasn't run · pnpm install",
      ),
    );
  });

  it("leaves the command out when settings can't be read, or it's blank", async () => {
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_project_settings"
        ? Promise.reject(new Error("gone"))
        : Promise.resolve(undefined),
    );
    const failed = render(<ProvisionPanel wt={wt} />);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("get_project_settings", {
        project: "corral",
      }),
    );
    await act(async () => {});
    expect(failed.container.querySelector(".pane-state")).toHaveTextContent(
      /^Setup hasn't run$/,
    );
    failed.unmount();

    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_project_settings"
        ? Promise.resolve({ setup_command: "   ", copy_globs: [] })
        : Promise.resolve(undefined),
    );
    const blank = render(<ProvisionPanel wt={wt} />);
    await act(async () => {});
    expect(blank.container.querySelector(".pane-state")).toHaveTextContent(
      /^Setup hasn't run$/,
    );
  });

  it("re-reads the command when the backend announces a project-settings save, even while its dialog is open", async () => {
    let command = "pnpm install";
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_project_settings"
        ? Promise.resolve({ setup_command: command, copy_globs: [] })
        : Promise.resolve(undefined),
    );
    const { container } = render(<ProvisionPanel wt={wt} />);
    await waitFor(() =>
      expect(container.querySelector(".pane-state")).toHaveTextContent(
        "pnpm install",
      ),
    );
    command = "bun install";
    act(() => {
      useStore.setState((s) => ({
        projectSettingsTarget: "corral",
        projectSettingsVersion: s.projectSettingsVersion + 1,
      }));
    });
    await waitFor(() =>
      expect(container.querySelector(".pane-state")).toHaveTextContent(
        "bun install",
      ),
    );
  });

  it("labels a failed setup with its exit code", () => {
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104, 105), running: false, exit_code: 1 },
        ],
      ]),
    });
    render(<ProvisionPanel wt={wt} />);
    expect(screen.getByText("Setup failed (exit 1)")).toBeInTheDocument();
    expect(screen.getByTestId("provision-terminal")).toBeInTheDocument();
  });

  it("doesn't claim a failure for a run the backend no longer has", async () => {
    // A spawn that failed is replaced by a synthetic failed run, and its
    // message is lost with it if the exit event never lands (a reload after
    // it fired). The empty entry that's left must settle as "outcome
    // unknown" — never as "failed (exit ?)", a failure that may not have
    // happened.
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(), dropped: 0, running: true, exit_code: null },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_provision_output"
        ? Promise.resolve(null)
        : Promise.resolve(undefined),
    );
    render(<ProvisionPanel wt={wt} />);

    await waitFor(() =>
      expect(
        screen.getByText("Setup ended, outcome unknown"),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText(/went down/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop setup" }),
    ).not.toBeInTheDocument();
  });

  it("replays the full backlog into a fresh terminal on mount", () => {
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104, 105), running: false, exit_code: 0 },
        ],
      ]),
    });
    render(<ProvisionPanel wt={wt} />);
    expect(writtenText()).toBe("hi");
  });

  it("re-runs setup and optimistically resets output/running state", () => {
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104, 105), running: false, exit_code: 1 },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "rerun_provision"
        ? Promise.resolve(undefined)
        : Promise.resolve(null),
    );
    render(<ProvisionPanel wt={wt} />);

    fireEvent.click(screen.getByRole("button", { name: "Run again" }));

    expect(invoke).toHaveBeenCalledWith("rerun_provision", {
      project: "corral",
      feature: "weeding",
    });
    expect(screen.getByText("Running setup…")).toBeInTheDocument();
    expect(
      useStore.getState().provisioning.get("corral/weeding")?.output.length,
    ).toBe(0);
  });

  it("shows an error toast when re-run fails", async () => {
    useStore.setState({
      provisioning: new Map([
        ["corral/weeding", { output: bytes(), running: false, exit_code: 1 }],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "rerun_provision"
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(null),
    );
    render(<ProvisionPanel wt={wt} />);

    fireEvent.click(screen.getByRole("button", { name: "Run again" }));

    await waitFor(() =>
      expect(useStore.getState().toasts).toEqual([
        expect.objectContaining({
          title: "Setup didn't start",
          output: "boom",
        }),
      ]),
    );
    expect(useStore.getState().provisioning.get("corral/weeding")).toEqual({
      output: bytes(),
      running: false,
      exit_code: null,
    });
  });

  it("shows a Stop button only while setup is running", () => {
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104, 105), running: false, exit_code: 0 },
        ],
      ]),
    });
    const { rerender } = render(<ProvisionPanel wt={wt} />);
    expect(
      screen.queryByRole("button", { name: "Stop setup" }),
    ).not.toBeInTheDocument();

    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104, 105), running: true, exit_code: null },
        ],
      ]),
    });
    rerender(<ProvisionPanel wt={wt} />);
    expect(
      screen.getByRole("button", { name: "Stop setup" }),
    ).toBeInTheDocument();
  });

  it("stops a running setup command", () => {
    useStore.setState({
      provisioning: new Map([
        ["corral/weeding", { output: bytes(), running: true, exit_code: null }],
      ]),
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
    render(<ProvisionPanel wt={wt} />);

    fireEvent.click(screen.getByRole("button", { name: "Stop setup" }));

    expect(invoke).toHaveBeenCalledWith("stop_provision", {
      key: "corral/weeding",
    });
  });

  it("shows a failed stop in the pane, with Stop again", async () => {
    useStore.setState({
      selectedId: "corral/weeding",
      activeTab: "setup",
      provisioning: new Map([
        ["corral/weeding", { output: bytes(), running: true, exit_code: null }],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "stop_provision"
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(null),
    );
    render(<ProvisionPanel wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop setup" }));

    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("Setup didn't stop · It's still running.");
    expect(useStore.getState().toasts).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Stop again" }));
    await waitFor(() =>
      expect(
        vi.mocked(invoke).mock.calls.filter(([c]) => c === "stop_provision"),
      ).toHaveLength(2),
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("fills the pane when the output didn't load, and loads it on Try again", async () => {
    useStore.setState({ selectedId: "corral/weeding", activeTab: "setup" });
    let fail = true;
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "get_provision_output" && fail
        ? Promise.reject(new Error("gone"))
        : Promise.resolve(null),
    );
    render(<ProvisionPanel wt={wt} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Setup output didn't load",
    );
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(
      vi
        .mocked(invoke)
        .mock.calls.filter(([c]) => c === "get_provision_output"),
    ).toHaveLength(2);
  });

  it("shows an error toast when stopping fails", async () => {
    useStore.setState({
      provisioning: new Map([
        ["corral/weeding", { output: bytes(), running: true, exit_code: null }],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "stop_provision"
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(null),
    );
    render(<ProvisionPanel wt={wt} />);

    fireEvent.click(screen.getByRole("button", { name: "Stop setup" }));

    await waitFor(() =>
      expect(useStore.getState().toasts).toEqual([
        expect.objectContaining({
          title: "Setup didn't stop",
          output: "boom",
        }),
      ]),
    );
  });
});

describe("ProvisionPanel terminal refit", () => {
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

  it("resizes the setup PTY when its container box changes", () => {
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104), running: true, exit_code: null },
        ],
      ]),
    });
    const triggerResize = captureResizeObserver();
    render(<ProvisionPanel wt={wt} />);
    const el = screen.getByTestId("provision-terminal");
    const scroller = el.parentElement as HTMLElement;
    Object.defineProperty(scroller, "clientWidth", {
      value: 640,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      value: 152,
      configurable: true,
    });
    vi.mocked(invoke).mockClear();

    triggerResize();

    // 640px pane, no padding in jsdom, 8px cells, 14px gutter -> 78 cols;
    // 152px tall, 16px rows -> 9 rows.
    expect(invoke).toHaveBeenCalledWith("resize_provision", {
      key: "corral/weeding",
      rows: 9,
      cols: 78,
    });
  });

  it("refits and resizes the setup PTY when the terminal font changes", () => {
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104), running: true, exit_code: null },
        ],
      ]),
    });
    captureResizeObserver();
    render(<ProvisionPanel wt={wt} />);
    const el = screen.getByTestId("provision-terminal");
    const scroller = el.parentElement as HTMLElement;
    Object.defineProperty(scroller, "clientWidth", {
      value: 640,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      value: 152,
      configurable: true,
    });
    vi.mocked(invoke).mockClear();

    act(() => {
      useStore.setState((s) => ({
        settings: { ...s.settings, terminal_font_size: 18 },
      }));
    });

    expect(invoke).toHaveBeenCalledWith("resize_provision", {
      key: "corral/weeding",
      rows: 9,
      cols: 78,
    });
  });

  it("does not resize the setup PTY while the panel measures zero", () => {
    useStore.setState({
      provisioning: new Map([
        [
          "corral/weeding",
          { output: bytes(104), running: true, exit_code: null },
        ],
      ]),
    });
    const triggerResize = captureResizeObserver();
    render(<ProvisionPanel wt={wt} />);
    vi.mocked(invoke).mockClear();

    // clientWidth/clientHeight stay 0 (jsdom default).
    triggerResize();

    expect(invoke).not.toHaveBeenCalledWith(
      "resize_provision",
      expect.anything(),
    );
  });
});
