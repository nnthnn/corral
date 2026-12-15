import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { matchSetting, setSettingsSearch } from "../lib/settings-search";
import { useStore } from "../store";
import type { CliLinkStatus, InstallCliLinkOutcome } from "../types";
import { CLI_KEYWORDS, CliLinkSection } from "./CliLinkSection";

const { mockInvoke } = vi.hoisted(() => ({ mockInvoke: vi.fn() }));
vi.mock("../lib/tauri", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn(),
}));

const status = (over: Partial<CliLinkStatus> = {}): CliLinkStatus => ({
  supported: true,
  target: "/Applications/Corral.app/Contents/MacOS/corral",
  link: "/usr/local/bin/corral",
  state: "missing",
  current_target: null,
  foreign_rm_command: null,
  can_install: true,
  sudo_command:
    "sudo mkdir -p /usr/local/bin && sudo ln -sf /Applications/Corral.app/Contents/MacOS/corral /usr/local/bin/corral",
  ...over,
});

/** Answer `cli_link_status` and, optionally, `install_cli_link`. */
function answer(
  initial: CliLinkStatus,
  installed?: InstallCliLinkOutcome,
): void {
  mockInvoke.mockImplementation((cmd: string) => {
    if (cmd === "cli_link_status") return Promise.resolve(initial);
    if (cmd === "install_cli_link") {
      return Promise.resolve(
        installed ?? {
          linked: true,
          message: null,
          status: status({ state: "linked" }),
        },
      );
    }
    return Promise.resolve(undefined);
  });
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  mockInvoke.mockReset();
  vi.mocked(writeText).mockReset();
});

describe("CliLinkSection", () => {
  it("renders nothing off macOS", () => {
    const { container } = render(<CliLinkSection supported={false} />);
    expect(container).toBeEmptyDOMElement();
    // And it never asks the backend about a link it can't manage.
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("offers a one-click install when /usr/local/bin is writable", async () => {
    answer(status());
    render(<CliLinkSection supported />);

    const button = await screen.findByRole("button", { name: "Install CLI" });
    expect(screen.getByText("Not on PATH")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Copy command" }),
    ).not.toBeInTheDocument();

    fireEvent.click(button);

    await waitFor(() =>
      expect(screen.getByText("On your PATH")).toBeInTheDocument(),
    );
    // The row moved on from the install outcome's status, without a second
    // status call, and shows what the link now points at.
    expect(
      screen.getByText(
        "/usr/local/bin/corral → /Applications/Corral.app/Contents/MacOS/corral",
      ),
    ).toBeInTheDocument();
    expect(
      mockInvoke.mock.calls.filter(([cmd]) => cmd === "cli_link_status"),
    ).toHaveLength(1);
  });

  it("copies the sudo command when the directory isn't writable", async () => {
    answer(status({ can_install: false }));
    render(<CliLinkSection supported />);

    const command =
      "sudo mkdir -p /usr/local/bin && sudo ln -sf /Applications/Corral.app/Contents/MacOS/corral /usr/local/bin/corral";
    expect(await screen.findByText(command)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Install CLI" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(command));
    // The button confirms with a check icon, not a second label.
    expect(
      screen.getByRole("button", { name: "Copy command" }).querySelector("svg"),
    ).toHaveClass("lucide-check");
  });

  it("shows a stale link's old target and still offers to fix it", async () => {
    answer(
      status({
        state: "stale",
        current_target: "/Applications/Corral 0.9.app/Contents/MacOS/corral",
      }),
    );
    render(<CliLinkSection supported />);

    expect(await screen.findByText("Stale link")).toBeInTheDocument();
    expect(
      screen.getByText("/Applications/Corral 0.9.app/Contents/MacOS/corral", {
        exact: false,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Install CLI" }),
    ).toBeInTheDocument();
  });

  it("never offers to overwrite a foreign regular file", async () => {
    answer(
      status({
        state: "foreign",
        can_install: true,
        foreign_rm_command: "sudo rm /usr/local/bin/corral",
      }),
    );
    render(<CliLinkSection supported />);

    expect(
      await screen.findByText("Another corral is on PATH"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Install CLI" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("sudo rm /usr/local/bin/corral"),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy remove command" }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("sudo rm /usr/local/bin/corral"),
    );
  });

  it("offers sudo rm -r for a foreign directory, not a rm that refuses it", async () => {
    answer(
      status({
        state: "foreign",
        can_install: false,
        foreign_rm_command: "sudo rm -r /usr/local/bin/corral",
      }),
    );
    render(<CliLinkSection supported />);

    expect(
      await screen.findByText("sudo rm -r /usr/local/bin/corral"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("sudo rm /usr/local/bin/corral"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Copy remove command" }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "sudo rm -r /usr/local/bin/corral",
      ),
    );
  });

  it("shows a retry when the first status read fails", async () => {
    // An older backend (no cli_link_status command) or a transient IPC error
    // used to leave the row on "Checking…" forever.
    let fail = true;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "cli_link_status") {
        return fail
          ? Promise.reject(new Error("command cli_link_status not found"))
          : Promise.resolve(status({ state: "linked" }));
      }
      return Promise.resolve(undefined);
    });
    render(<CliLinkSection supported />);

    expect(await screen.findByText("Couldn't check")).toBeInTheDocument();
    expect(
      screen.getByText(/command cli_link_status not found/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Checking…")).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("On your PATH")).toBeInTheDocument();
    expect(screen.queryByText("Couldn't check")).not.toBeInTheDocument();
  });

  it("re-checks after a foreign file is removed, without reopening Settings", async () => {
    // Foreign first: the user copies `sudo rm`, runs it, clicks Re-check.
    answer(status({ state: "foreign", can_install: true }));
    render(<CliLinkSection supported />);
    await screen.findByText("Another corral is on PATH");

    // The next status read sees the path empty and writable again, so the
    // row offers the one-click install.
    answer(status({ state: "missing", can_install: true }));
    fireEvent.click(screen.getByRole("button", { name: "Re-check" }));
    expect(
      await screen.findByRole("button", { name: "Install CLI" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Another corral is on PATH"),
    ).not.toBeInTheDocument();
  });

  it("reports why an install click failed without hiding the status", async () => {
    // `can_install` said yes, then the write was refused (a regular file
    // appeared in between, or the directory turned out not writable): the
    // backend's message is shown and the fresh status still renders.
    answer(status({ can_install: true }), {
      linked: false,
      message:
        "/usr/local/bin/corral is a regular file, not a symlink corral created",
      status: status({ state: "foreign", can_install: true }),
    });
    render(<CliLinkSection supported />);

    fireEvent.click(await screen.findByRole("button", { name: "Install CLI" }));
    expect(
      await screen.findByText(/regular file, not a symlink corral created/),
    ).toBeInTheDocument();
    expect(screen.getByText("Another corral is on PATH")).toBeInTheDocument();
  });

  it("keeps the error text when the install call rejects and the row re-reads", async () => {
    // A rejected call (ACL/IPC failure, older backend) sets an error and
    // then re-reads the link — the re-read must not clear the message it is
    // answering for. The row keeps the old "Not on PATH" state, with the
    // Install button and the error visible.
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "cli_link_status") return Promise.resolve(status());
      if (cmd === "install_cli_link") {
        return Promise.reject(new Error("IPC permission denied"));
      }
      return Promise.resolve(undefined);
    });
    render(<CliLinkSection supported />);

    fireEvent.click(await screen.findByRole("button", { name: "Install CLI" }));
    expect(
      await screen.findByText(/IPC permission denied/),
    ).toBeInTheDocument();
    expect(screen.getByText("Not on PATH")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Install CLI" }),
    ).toBeInTheDocument();
  });

  it("doesn't paint an error under the green chip when the link is already done", async () => {
    // `install_in` can error after the swap already landed: the outcome says
    // `linked: true` with a leftover message. The row is On your PATH, so
    // showing a raw io error underneath would be a lie.
    answer(status({ can_install: true }), {
      linked: true,
      message: "io error: rename failed (already replaced)",
      status: status({ state: "linked" }),
    });
    render(<CliLinkSection supported />);

    fireEvent.click(await screen.findByRole("button", { name: "Install CLI" }));
    expect(await screen.findByText("On your PATH")).toBeInTheDocument();
    expect(screen.queryByText(/rename failed/)).not.toBeInTheDocument();
  });

  it("derives the directory in the sudo hint from the link path", async () => {
    // Not hardcoded `/usr/local/bin`: the hint and the command above it must
    // name the same directory, whatever `cli_install::LINK_DIR` is.
    answer(
      status({
        can_install: false,
        link: "/opt/corral/bin/corral",
        sudo_command:
          "sudo mkdir -p /opt/corral/bin && sudo ln -sf /Applications/Corral.app/Contents/MacOS/corral /opt/corral/bin/corral",
      }),
    );
    render(<CliLinkSection supported />);

    // The link path is the first thing in the row; the hint sentence is the
    // one the derived directory sits in.
    expect(
      await screen.findByText(/isn't writable by Corral/),
    ).toBeInTheDocument();
    const hint = screen.getByText(/isn't writable by Corral/);
    expect(hint.querySelector("code")).toHaveTextContent("/opt/corral/bin");
    expect(hint).not.toHaveTextContent("/usr/local/bin");
  });

  it("says plainly when the build has no CLI to link", async () => {
    answer(status({ target: null, sudo_command: null, can_install: false }));
    render(<CliLinkSection supported />);

    expect(
      await screen.findByText(/no bundled corral CLI to link/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Install CLI" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Copy command" }),
    ).not.toBeInTheDocument();
  });

  it("shows the linked target and no action when already installed", async () => {
    answer(status({ state: "linked", can_install: true }));
    render(<CliLinkSection supported />);

    expect(await screen.findByText("On your PATH")).toBeInTheDocument();
    expect(
      screen.getByText(
        "/usr/local/bin/corral → /Applications/Corral.app/Contents/MacOS/corral",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Install CLI" }),
    ).not.toBeInTheDocument();
  });

  it("says so plainly if the backend answers unsupported on macOS", async () => {
    // The spawn_blocking join-error fallback (or an older backend) can
    // answer supported:false even though the prop said macOS. Every state
    // branch would be false, so without its own guard the row would sit on
    // "Checking…" forever.
    answer(status({ supported: false, target: null, sudo_command: null }));
    render(<CliLinkSection supported />);

    expect(await screen.findByText("Unavailable")).toBeInTheDocument();
    expect(
      screen.getByText(/isn't available in this build/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Checking…")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Install CLI" }),
    ).not.toBeInTheDocument();
  });

  it("clears a stale install failure once Re-check sees the new state", async () => {
    // Install failed over a foreign file. The user removes it and clicks
    // Re-check: the row moves to Not on PATH with an Install button, and the
    // old failure sentence must not still be sitting under it.
    answer(status({ can_install: true }), {
      linked: false,
      message:
        "/usr/local/bin/corral is a regular file, not a symlink corral created",
      status: status({ state: "foreign", can_install: false }),
    });
    render(<CliLinkSection supported />);
    fireEvent.click(await screen.findByRole("button", { name: "Install CLI" }));
    expect(
      await screen.findByText(/regular file, not a symlink corral created/),
    ).toBeInTheDocument();

    answer(status({ state: "missing", can_install: true }));
    fireEvent.click(screen.getByRole("button", { name: "Re-check" }));
    expect(
      await screen.findByRole("button", { name: "Install CLI" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/regular file, not a symlink corral created/),
    ).not.toBeInTheDocument();
  });

  it("re-arms the Copied confirmation on a second click, and clears it on unmount", async () => {
    // The 2s confirmation timer lives in a ref: a second Copy click inside
    // the window re-arms it instead of letting the first timer turn the
    // check mark off early, and unmounting clears it rather than leaving a
    // timer firing into a gone component.
    vi.mocked(writeText).mockResolvedValue();
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    answer(status({ can_install: false }));
    const { unmount } = render(<CliLinkSection supported />);
    await screen.findByRole("button", { name: "Copy command" });
    const copyBtn = () => screen.getByRole("button", { name: "Copy command" });

    fireEvent.click(copyBtn());
    await vi.waitFor(() =>
      expect(copyBtn().querySelector("svg")).toHaveClass("lucide-check"),
    );

    // A second click calls clearTimeout while a timer is armed — the first
    // timer is cancelled so it can't flip the check mark off early.
    clearSpy.mockClear();
    fireEvent.click(copyBtn());
    await vi.waitFor(() =>
      expect(copyBtn().querySelector("svg")).toHaveClass("lucide-check"),
    );
    expect(clearSpy).toHaveBeenCalled();

    // Unmount cancels the still-armed timer too.
    clearSpy.mockClear();
    unmount();
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it("filters by its search keywords", async () => {
    answer(status());
    const { container } = render(
      <CliLinkSection group="editor-terminal" supported />,
    );
    const section = container.querySelector("section") as HTMLElement;
    expect(await screen.findByText("Not on PATH")).toBeInTheDocument();
    expect(matchSetting(CLI_KEYWORDS, "symlink").shown).toBe(true);
    expect(matchSetting(CLI_KEYWORDS, "harness").shown).toBe(false);

    // Drive the shared search query the way the header's search input does:
    // the subscription re-renders the row with the new query.
    act(() => {
      setSettingsSearch("harness");
    });
    await vi.waitFor(() => expect(section).toHaveAttribute("hidden"));
    act(() => {
      setSettingsSearch("");
    });
  });
});
