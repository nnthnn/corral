import { invoke } from "@tauri-apps/api/core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalShortcuts } from "../hooks/useGlobalShortcuts";
import { useStore } from "../store";
import type { Settings } from "../types";
import { scrollTopToReveal } from "./SettingsForm";
import styles from "./SettingsForm.module.css";
import { SettingsPanel } from "./SettingsPanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

/** Dispatch mocked invokes by command name. The settings form calls
 * `list_monospace_fonts` on mount, so order-based `mockResolvedValueOnce`
 * chains would hand a test's save-specific value to that call instead. */
function mockInvoke(
  handlers: Partial<Record<string, () => Promise<unknown>>>,
): void {
  vi.mocked(invoke).mockImplementation(((cmd: string) => {
    const handler = handlers[cmd];
    return handler ? handler() : Promise.resolve(undefined);
  }) as typeof invoke);
}

/** The backend's platform facts as the form fetches them on mount. */
const PLATFORM_DEFAULTS = {
  cli_link_supported: false,
  co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
  session_output_pull: false,
  is_macos: false,
};

const MACOS_DEFAULTS = {
  cli_link_supported: true,
  co_author_trailer: "Co-Authored-By: Corral <noreply@getcorral.app>",
  session_output_pull: true,
  is_macos: true,
};

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  // Answer the advisory mount-time fetch every test starts with. Tests that
  // care about the platform defaults override this via `mockInvoke`; leaving
  // it unmocked would make the form's `.then` throw on `undefined` in every
  // test that merely renders the panel.
  mockInvoke({
    platform_defaults: async () => PLATFORM_DEFAULTS,
  });
});

describe("SettingsPanel", () => {
  it("renders nothing interactive when closed", () => {
    render(<SettingsPanel />);
    expect(screen.queryByText("Settings")).not.toBeInTheDocument();
  });

  it("prefills from the current settings when opened", () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: {
        ...s.settings,
        worktrees_root: "~/wt",
        terminal_font_size: 18,
      },
    }));
    render(<SettingsPanel />);
    expect(screen.getByLabelText("Worktrees root")).toHaveValue("~/wt");
    expect(screen.getByDisplayValue("18")).toBeInTheDocument();
  });

  it("no longer offers the dead Editor command and Terminal app fields", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);
    expect(screen.queryByLabelText("Editor command")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Terminal app")).not.toBeInTheDocument();
  });

  it("shows the storage hint the backend sends", async () => {
    // The hint's wording lives in the backend (`secret::BACKEND_DESCRIPTION`);
    // the sentence the user reads is pinned on that side. What this test pins
    // is the wiring: whatever the command answers is what the form shows,
    // verbatim — so a hard-coded sentence creeping back into the component
    // (or the two drifting apart) fails here.
    const storage = "saved in an owner-only file (test wording)";
    mockInvoke({
      linear_key_storage: async () => storage,
    });
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, linear_api_key_set: true },
    }));
    render(<SettingsPanel />);
    expect(
      await screen.findByText(`This key is ${storage}.`, { exact: false }),
    ).toBeInTheDocument();
  });

  it("asks the user to re-enter a key left in the old system keychain", async () => {
    // macOS only: the backend answers whether a pre-upgrade build left the key
    // in the login Keychain, which this build can't read. Without the hint,
    // Linear search just starts 401-ing with no explanation.
    mockInvoke({
      linear_key_in_system_keychain: async () => true,
    });
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, linear_api_key_set: false },
    }));
    render(<SettingsPanel />);
    expect(
      await screen.findByText(/enter the key again to restore it/i),
    ).toBeInTheDocument();

    // Dismissing hides it until the panel is opened again.
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss", hidden: true }),
    );
    expect(
      screen.queryByText(/enter the key again to restore it/i),
    ).not.toBeInTheDocument();
  });

  it("says nothing about the keychain when no old key is left behind", async () => {
    mockInvoke({
      linear_key_in_system_keychain: async () => false,
    });
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, linear_api_key_set: false },
    }));
    render(<SettingsPanel />);
    expect(
      await screen.findByText(/This key is|Stored in an owner-only file/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/enter the key again/i)).not.toBeInTheDocument();
  });

  it("lists the selectable harnesses without the retired OpenCode v1", () => {
    useStore.setState((s) => ({ settingsOpen: true, settings: s.settings }));
    render(<SettingsPanel />);
    const options = screen.getByLabelText("Harness").querySelectorAll("option");
    expect([...options].map((o) => o.textContent)).toEqual([
      "Claude Code",
      "OpenCode v2",
      "Pi",
    ]);
  });

  it("keeps the retired OpenCode v1 option while it's the current selection", () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, harness: "opencode" },
    }));
    render(<SettingsPanel />);
    const options = screen.getByLabelText("Harness").querySelectorAll("option");
    expect([...options].map((o) => o.textContent)).toEqual([
      "Claude Code",
      "OpenCode v2",
      "OpenCode v1 (legacy)",
      "Pi",
    ]);
  });

  it("hides the Claude Code executable field while the opencode v1 harness is selected", () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, harness: "opencode" },
    }));
    render(<SettingsPanel />);
    expect(
      screen.queryByText("Claude Code executable"),
    ).not.toBeInTheDocument();
    expect(
      screen.getAllByText("OpenCode v1 executable")[0],
    ).toBeInTheDocument();
  });

  it("shows the Claude Code executable field while the claude harness is selected", () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, harness: "claude" },
    }));
    render(<SettingsPanel />);
    expect(
      screen.getAllByText("Claude Code executable")[0],
    ).toBeInTheDocument();
    expect(
      screen.queryByText("OpenCode v1 executable"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("OpenCode v2 executable"),
    ).not.toBeInTheDocument();
  });

  it("shows the OpenCode v2 executable field while the opencode2 harness is selected", () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, harness: "opencode2" },
    }));
    render(<SettingsPanel />);
    expect(
      screen.getAllByText("OpenCode v2 executable")[0],
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Claude Code executable"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("OpenCode v1 executable"),
    ).not.toBeInTheDocument();
  });

  it("toggles the embedded browser setting only for the opencode2 harness", async () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, harness: "opencode2" },
    }));
    mockInvoke({ save_settings: async () => undefined });
    render(<SettingsPanel />);

    const toggle = screen.getByRole("checkbox", {
      name: /embedded browser/i,
    });
    // It's an agent setting (OpenCode v2's browser tools), so it sits in
    // Agent with the other harness-specific rows, not in Power.
    expect(toggle.closest("#settings-section-agent")).not.toBeNull();
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await vi.waitFor(() =>
      expect(useStore.getState().settings.browser_enabled).toBe(false),
    );
  });

  it("hides the embedded browser setting under other harnesses", () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, harness: "claude" },
    }));
    render(<SettingsPanel />);
    expect(
      screen.queryByRole("checkbox", { name: /embedded browser/i }),
    ).not.toBeInTheDocument();
  });

  it("shows the Pi executable field while the pi harness is selected", () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, harness: "pi" },
    }));
    render(<SettingsPanel />);
    expect(screen.getAllByText("Pi executable")[0]).toBeInTheDocument();
    expect(
      screen.queryByText("Claude Code executable"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("OpenCode v2 executable"),
    ).not.toBeInTheDocument();
  });

  it("saves and applies the font size live, staying open after Save", async () => {
    const setFontSize = vi.fn();
    const setFontFamily = vi.fn();
    useStore.setState({
      settingsOpen: true,
      sessionMgr: { setFontSize, setFontFamily } as never,
    });
    mockInvoke({ save_settings: async () => undefined });
    render(<SettingsPanel />);
    fireEvent.change(
      screen.getByDisplayValue(
        String(useStore.getState().settings.terminal_font_size),
      ),
      {
        target: { value: "22" },
      },
    );
    fireEvent.click(screen.getByText("Save"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("save_settings", expect.anything()),
    );
    expect(setFontSize).toHaveBeenCalledWith(22);
    expect(useStore.getState().settingsOpen).toBe(true);
  });

  it("offers the system's installed monospaced fonts in its own list", async () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({
      list_monospace_fonts: async () => [
        "CaskaydiaCove Nerd Font Mono",
        "JetBrains Mono",
      ],
    });
    render(<SettingsPanel />);

    const input = screen.getByRole("combobox", { name: "Terminal font" });
    // The list opens on focus/click (not only after a keystroke).
    fireEvent.click(input);
    const listbox = screen.getByRole("listbox", {
      name: "Installed monospaced fonts",
    });
    await vi.waitFor(() =>
      expect(
        [...listbox.querySelectorAll('[role="option"]')].map(
          (o) => o.textContent,
        ),
      ).toEqual([
        "CaskaydiaCove Nerd Font Mono",
        "JetBrains Mono",
        // Always appended so the generic keyword is pickable even when the
        // backend enumeration returns a full list.
        "monospace",
      ]),
    );
  });

  it("previews each font in the list as the highlight moves, before picking", async () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({
      list_monospace_fonts: async () => ["Hack", "JetBrains Mono"],
    });
    render(<SettingsPanel />);
    // Wait for the installed list to land before opening it — the fallback
    // list is what renders in the first frame.
    await act(async () => {});

    const input = screen.getByRole("combobox", { name: "Terminal font" });
    // Blank field: the preview falls back to the built-in stack.
    expect(
      screen.getByLabelText(/Terminal font preview/).style.fontFamily,
    ).toContain("ui-monospace");
    expect(screen.getByText("Preview · Default")).toBeTruthy();

    fireEvent.click(input);
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    // Arrow into the list: the preview shows the highlighted family without
    // the field's value changing (nothing chosen yet).
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const preview = () => screen.getByLabelText(/Terminal font preview/);
    expect(preview().style.fontFamily).toMatch(/^"?Hack/);
    expect(input).toHaveValue("");
    expect(screen.getByText("Preview · Hack · not chosen yet")).toBeTruthy();
    // The combobox points at the highlighted option via aria-activedescendant.
    expect(input.getAttribute("aria-activedescendant")).toMatch(/-0$/);
    expect(
      document.getElementById(
        input.getAttribute("aria-activedescendant") ?? "",
      ),
    ).toHaveAttribute("aria-selected", "true");

    // Next option previews the next face, still without committing.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(preview().style.fontFamily).toContain('"JetBrains Mono"');
    expect(input).toHaveValue("");

    // Enter picks the highlighted font and closes the list; the preview keeps
    // showing it as the chosen value.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("JetBrains Mono");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(preview().style.fontFamily).toContain('"JetBrains Mono"');
    expect(screen.getByText("Preview · JetBrains Mono")).toBeTruthy();
  });

  it("scrolls the list so the highlighted option stays visible", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `Font ${i}`);
    useStore.setState({ settingsOpen: true });
    mockInvoke({ list_monospace_fonts: async () => many });
    render(<SettingsPanel />);
    await act(async () => {});

    const input = screen.getByRole("combobox", { name: "Terminal font" });
    fireEvent.click(input);
    const listbox = screen.getByRole("listbox");
    // jsdom's layout is all zeros, so the real scroll math is pinned by the
    // `scrollTopToReveal` cases at the end of this file; here we pin the
    // wiring: the list's own `scrollTop` is moved as the highlight walks past
    // the visible rows, and the active row stays fully inside the list's
    // viewport.
    // Simulate a 100px-tall viewport with 20px rows: each row's rect follows
    // the list's live scrollTop (jsdom really stores the assignment).
    const listTop = 100;
    const listBottom = 200;
    const rowY = (i: number) => listTop + i * 20 - listbox.scrollTop;
    // `getBoundingClientRect` on the listbox is fixed; on rows it follows
    // `rowY`. Install the mocks after `scrollTop` is set (the jsdom accessor
    // is real and works).
    vi.spyOn(listbox, "getBoundingClientRect").mockReturnValue({
      top: listTop,
      bottom: listBottom,
      left: 0,
      right: 200,
      width: 200,
      height: 100,
    } as DOMRect);
    const rows = [...listbox.querySelectorAll('[role="option"]')];
    for (const row of rows) {
      // Resolve the row's index from the live DOM at call time: the component
      // re-queries rows on every highlight move.
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
        const i = rows.indexOf(row);
        return {
          top: rowY(i),
          bottom: rowY(i) + 20,
          left: 0,
          right: 200,
          width: 200,
          height: 20,
        } as DOMRect;
      });
    }
    // Arrowing down past the 5 visible rows: the list scrolls just enough to
    // keep the highlighted row fully inside its viewport at every step.
    for (let n = 0; n < 8; n++) {
      fireEvent.keyDown(input, { key: "ArrowDown" });
      const r = rows[n].getBoundingClientRect();
      expect(r.top).toBeGreaterThanOrEqual(listTop);
      expect(r.bottom).toBeLessThanOrEqual(listBottom);
    }
    expect(listbox.scrollTop).toBe(60);
    // Arrowing back up brings the scroll back to the top.
    for (let n = 0; n < 8; n++) fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(rows[0]).toHaveAttribute("aria-selected", "true");
    expect(listbox.scrollTop).toBe(0);
    expect(rowY(0)).toBe(listTop);
  });

  it("Escape with the real global shortcuts mounted closes only the list", async () => {
    // The bug this guards: `useGlobalShortcuts` binds Escape on `document`,
    // which fires *before* React's synthetic `onKeyDown` — so the picker has
    // to claim Escape rather than rely on `stopPropagation`, or Escape would
    // also close Settings and discard the draft. Mounting the real hook is
    // what makes this assertion able to fail (tests without it can't).
    function Harness() {
      useGlobalShortcuts();
      return <SettingsPanel />;
    }
    useStore.setState({ settingsOpen: true });
    render(<Harness />);
    const input = screen.getByRole("combobox", { name: "Terminal font" });
    fireEvent.click(input);
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(useStore.getState().settingsOpen).toBe(true);

    // Once the list is closed, Escape closes Settings again — the claim is
    // released, not stuck on.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useStore.getState().settingsOpen).toBe(false);
  });

  it("Enter with the list open and nothing highlighted submits the form", async () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);
    fireEvent.change(screen.getByLabelText("Terminal font size"), {
      target: { value: "20" },
    });
    const input = screen.getByRole("combobox", { name: "Terminal font" });
    // Clicking opens the list with no option highlighted, so Enter must close
    // it without preventing the default — the keydown is left to the form,
    // which saves (same path as pressing Enter in any other Settings field).
    fireEvent.click(input);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    const notPrevented = fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByRole("listbox")).toBeNull();
    // fireEvent.keyDown returns false when the handler called preventDefault.
    expect(notPrevented).toBe(true);
  });

  it("reverts the hover preview when the list closes without a pick", async () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, terminal_font_family: "Hack" },
    }));
    mockInvoke({
      list_monospace_fonts: async () => ["Hack", "JetBrains Mono"],
    });
    render(<SettingsPanel />);
    await act(async () => {});
    const input = screen.getByRole("combobox", { name: "Terminal font" });
    // Hovering an option previews it.
    fireEvent.click(input);
    await screen.findByRole("option", { name: "JetBrains Mono" });
    fireEvent.mouseEnter(
      screen.getByRole("option", { name: "JetBrains Mono" }),
    );
    const preview = () => screen.getByLabelText(/Terminal font preview/);
    expect(preview().style.fontFamily).toContain('"JetBrains Mono"');
    // Escape closes the list and restores the chosen font in the preview.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(preview().style.fontFamily).toContain("Hack");
    expect(screen.getByText("Preview · Hack")).toBeTruthy();
    // The chosen value wasn't changed.
    expect(input).toHaveValue("Hack");
  });

  it("previews the terminal font live as the family is typed", async () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({
      list_monospace_fonts: async () => ["Hack", "JetBrains Mono"],
    });
    render(<SettingsPanel />);

    const preview = screen.getByLabelText(/Terminal font preview/);
    const familyInput = screen.getByRole("combobox", {
      name: "Terminal font",
    });
    // Blank means the built-in stack; the sample still renders.
    expect(preview.style.fontFamily).toContain("ui-monospace");
    expect(preview.textContent).toContain("corral new checkout-flow");
    expect(preview.textContent).toContain("The quick brown fox");
    expect(screen.getByText("Preview · Default")).toBeTruthy();

    // Typing a family updates the sample immediately, before Save.
    fireEvent.change(familyInput, { target: { value: "JetBrains Mono" } });
    expect(preview.style.fontFamily).toBe(
      '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace',
    );
    expect(screen.getByText("Preview · JetBrains Mono")).toBeTruthy();

    // The preview sits inside the same (now single-column) field row as the
    // input, above it — not beside it in the control column.
    expect(preview.closest("[data-settings-field]")).toBe(
      familyInput.closest("[data-settings-field]"),
    );
    expect(
      preview.compareDocumentPosition(familyInput) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("scales the font preview with the terminal font size field", () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({ list_monospace_fonts: async () => [] });
    render(<SettingsPanel />);

    const preview = screen.getByLabelText(/Terminal font preview/);
    fireEvent.change(screen.getByLabelText("Terminal font size"), {
      target: { value: "20" },
    });
    expect(preview.style.fontSize).toBe("20px");

    // An incomplete value mid-typing falls back to the built-in size rather
    // than rendering at 0px or NaN.
    fireEvent.change(screen.getByLabelText("Terminal font size"), {
      target: { value: "" },
    });
    expect(preview.style.fontSize).toBe("");
  });

  it("warns when the configured font isn't installed on this machine", async () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, terminal_font_family: "Nonexistent Mono" },
    }));
    mockInvoke({
      list_monospace_fonts: async () => ["Hack", "JetBrains Mono"],
    });
    render(<SettingsPanel />);

    expect(
      await screen.findByText(/“Nonexistent Mono” isn't installed/),
    ).toBeInTheDocument();
  });

  it("doesn't warn about an installed font", async () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, terminal_font_family: "Hack" },
    }));
    mockInvoke({ list_monospace_fonts: async () => ["Hack"] });
    render(<SettingsPanel />);

    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("list_monospace_fonts", undefined),
    );
    expect(screen.queryByText(/isn't among/)).not.toBeInTheDocument();
  });

  it("doesn't claim a font is missing when the scan itself failed", async () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, terminal_font_family: "Nonexistent Mono" },
    }));
    mockInvoke({
      list_monospace_fonts: async () => {
        throw new Error("not allowed");
      },
    });
    render(<SettingsPanel />);

    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("list_monospace_fonts", undefined),
    );
    expect(screen.queryByText(/isn't among/)).not.toBeInTheDocument();
  });

  it("closes via the header's Cancel button, which replaces the back arrow", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);
    expect(
      screen.queryByRole("button", { name: "Back" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useStore.getState().settingsOpen).toBe(false);
  });

  it("no longer shows the Esc hint now that there's a close button", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);
    expect(screen.queryByText("Esc")).not.toBeInTheDocument();
  });

  it("puts Save on the outside, after Cancel", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    const cancel = screen.getByRole("button", { name: "Cancel" });
    const save = screen.getByRole("button", { name: "Save" });
    expect(
      cancel.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("puts the unsaved marker just before Cancel, with Save rightmost", () => {
    useStore.setState({ settingsOpen: true });
    const { container } = render(<SettingsPanel />);

    act(() => {
      fireEvent.change(screen.getByLabelText("Scrollback buffer (KB)"), {
        target: { value: "512" },
      });
    });

    // The marker is an ordinary flex item in the title row, leading the
    // right-hand group: [... search] [marker] [Cancel] [Save]. It takes the
    // group's `margin-left: auto`, so appearing grows the group leftwards and
    // neither the buttons nor the search field move.
    const marker = screen.getByText("Unsaved changes");
    expect(marker).toHaveClass(styles.unsaved);
    const row = container.querySelector(".settings-title-row") as HTMLElement;
    const children = [...row.children];
    const at = children.indexOf(marker);
    expect(at).toBeGreaterThan(-1);
    expect(children.slice(at + 1)).toEqual([
      screen.getByRole("button", { name: "Cancel" }),
      screen.getByRole("button", { name: "Save" }),
    ]);
  });

  it("shows no unsaved marker until something changes", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
  });

  it("shows a save error on whichever section is open", () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({
      save_settings: async () => {
        throw new Error("disk full");
      },
    });
    render(<SettingsPanel />);

    // Start on Power, then save: the error used to render inside the first
    // page's panel, invisible from here.
    act(() => {
      fireEvent.click(screen.getByRole("link", { name: "Power" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    return screen.findByText("Error: disk full").then((error) => {
      expect(error).toBeVisible();
    });
  });

  it("discards unsaved edits when closed from Cancel or Escape", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    const size = screen.getByLabelText(
      "Terminal font size",
    ) as HTMLInputElement;
    act(() => {
      fireEvent.change(size, { target: { value: "20" } });
    });
    expect(size.value).toBe("20");

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    act(() => {
      useStore.setState({ settingsOpen: true });
    });

    // The form remounts on every open, so the draft never outlives the panel.
    expect(
      (screen.getByLabelText("Terminal font size") as HTMLInputElement).value,
    ).toBe("13");
    expect(useStore.getState().settings.terminal_font_size).toBe(13);
  });

  it("starts from the whole form again when reopened", () => {
    useStore.setState({ settingsOpen: true });
    const { rerender } = render(<SettingsPanel />);
    act(() => {
      fireEvent.change(screen.getByLabelText("Search settings"), {
        target: { value: "harness" },
      });
    });

    act(() => {
      useStore.setState({ settingsOpen: false });
    });
    rerender(<SettingsPanel />);
    act(() => {
      useStore.setState({ settingsOpen: true });
    });
    rerender(<SettingsPanel />);

    expect(
      (screen.getByLabelText("Search settings") as HTMLInputElement).value,
    ).toBe("");
  });

  it("opens at the top, not where the last open was scrolled", () => {
    // The pane outlives the form (only the form is keyed per open), so its
    // scroll position would otherwise carry over into the next open.
    useStore.setState({ settingsOpen: false });
    const { rerender } = render(<SettingsPanel />);
    const pane = document.getElementById("settings-pane") as HTMLElement;
    const scroll = vi.spyOn(pane, "scrollTo");

    act(() => {
      useStore.setState({ settingsOpen: true });
    });
    rerender(<SettingsPanel />);

    expect(scroll).toHaveBeenCalledWith({ top: 0, behavior: "instant" });
  });

  it("has a single Cancel button, in the header", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);
    expect(screen.getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
  });

  it("shows an error on save failure", async () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({
      save_settings: async () => {
        throw new Error("disk full");
      },
    });
    render(<SettingsPanel />);
    fireEvent.click(screen.getByText("Save"));
    await screen.findByText("Error: disk full");
  });

  it("marks unsaved changes, and clears the mark once saved", async () => {
    useStore.setState({ settingsOpen: true });
    const save = vi.fn(async () => undefined);
    mockInvoke({ save_settings: save });
    render(<SettingsPanel />);

    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();

    const scrollback = screen.getByLabelText("Scrollback buffer (KB)");
    act(() => {
      fireEvent.change(scrollback, { target: { value: "512" } });
    });
    expect(screen.getByText("Unsaved changes")).toBeVisible();

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await vi.waitFor(() =>
      expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument(),
    );
  });

  it("doesn't report edits on open, whatever the stored values look like", () => {
    // A stored value can differ from what the field shows in the two ways the
    // form still normalizes — padding around a path, and a number outside
    // the field's range — and neither may read as an edit.
    const stored: Partial<Settings> = {
      worktrees_root: " ~/worktrees ",
      harness: "opencode2",
      opencode2_executable_path: " /usr/local/bin/opencode ",
      extra_instructions: "  be careful.\n",
      scrollback_kb: 32,
      diff_font_size: 40,
      linear_api_key_set: true,
    };
    const base = useStore.getState().settings;
    for (const [key, value] of Object.entries(stored)) {
      useStore.setState({
        settingsOpen: true,
        settings: { ...base, ...stored },
      });
      const { unmount } = render(<SettingsPanel />);
      expect(
        screen.queryByText("Unsaved changes"),
        `${key} = ${JSON.stringify(value)}`,
      ).not.toBeInTheDocument();
      unmount();
    }
  });

  it("doesn't mark anything unsaved when opened on a real saved blob", () => {
    // A real `settings.json` omits fields an older build never wrote
    // (`browser_enabled`, `linear_api_key`); that must not read as an edit.
    // This is the bug where Settings opened dirty on a real profile but not in
    // the defaults-based fixtures.
    useStore.setState(useStore.getInitialState());
    useStore.setState({
      settingsOpen: true,
      settings: {
        notifications_enabled: true,
        terminal_font_size: 13,
        diff_font_size: 16,
        collapsed_groups: [],
        project_order: [],
        sidebar_collapsed: false,
        changes_collapsed: false,
        sidebar_width: 320,
        changes_width: 384,
        extra_instructions: "be careful",
        skip_permissions: false,
        co_author_trailer: true,
        sound_enabled: true,
        sound_choice: "chime",
        terminal_font_family: "",
        scrollback_kb: 256,
        delete_branch_default: true,
        caffeinate_enabled: true,
        worktrees_root: "",
        idle_timeout_enabled: false,
        idle_timeout_minutes: 30,
        claude_executable_path: "",
        harness: "opencode2",
        opencode_executable_path: "",
        opencode2_executable_path: "",
        pi_executable_path: "",
        linear_api_key_set: true,
      } as unknown as Settings,
    });
    render(<SettingsPanel />);
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
  });

  it("neither opens dirty nor writes new keys for a blob that omits them", async () => {
    // The `4414993` bug: a `settings.json` written before `browser_enabled`
    // and `linear_api_key_set` existed. The draft must not invent those keys —
    // inventing one reads as an edit on open, and writing it changes a blob
    // the user never touched.
    useStore.setState(useStore.getInitialState());
    const stored = {
      notifications_enabled: true,
      terminal_font_size: 13,
      diff_font_size: 16,
      collapsed_groups: [],
      project_order: [],
      sidebar_collapsed: false,
      changes_collapsed: false,
      sidebar_width: 320,
      changes_width: 384,
      extra_instructions: "",
      skip_permissions: false,
      co_author_trailer: false,
      sound_enabled: false,
      sound_choice: "chime",
      terminal_font_family: "",
      scrollback_kb: 256,
      delete_branch_default: true,
      caffeinate_enabled: true,
      worktrees_root: "",
      idle_timeout_enabled: false,
      idle_timeout_minutes: 30,
      claude_executable_path: "",
      harness: "claude",
      opencode_executable_path: "",
      opencode2_executable_path: "",
      pi_executable_path: "",
    } as unknown as Settings;
    useStore.setState({ settingsOpen: true, settings: stored });
    const save = vi.fn(async () => undefined);
    mockInvoke({ save_settings: save });
    render(<SettingsPanel />);

    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    const written = vi
      .mocked(invoke)
      .mock.calls.find(([cmd]) => cmd === "save_settings")?.[1] as {
      settings: Settings;
    };
    expect(Object.keys(written.settings).sort()).toEqual(
      Object.keys(stored).sort(),
    );
  });

  it("keeps a hidden harness's executable path when the harness is switched", async () => {
    // The inactive harnesses' fields are hidden, not dropped: a path typed for
    // Claude must still be written after switching to Pi, or picking a harness
    // would silently discard the others' configuration.
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, harness: "claude" },
    }));
    mockInvoke({ save_settings: async () => undefined });
    render(<SettingsPanel />);

    act(() => {
      fireEvent.change(screen.getByLabelText("Claude Code executable"), {
        target: { value: "/opt/claude/bin/claude" },
      });
      fireEvent.change(screen.getByLabelText("Harness"), {
        target: { value: "pi" },
      });
    });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });

    await vi.waitFor(() =>
      expect(useStore.getState().settings.harness).toBe("pi"),
    );
    expect(useStore.getState().settings.claude_executable_path).toBe(
      "/opt/claude/bin/claude",
    );
  });

  it("stops marking unsaved once an edit is undone", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    const scrollback = screen.getByLabelText("Scrollback buffer (KB)");
    for (const value of ["512", "256"]) {
      act(() => {
        fireEvent.change(scrollback, { target: { value } });
      });
    }
    // The check compares against what's stored, not "did anything change
    // since mount", so backing out of an edit clears it.
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
  });

  it("keeps marking unsaved when the save fails", async () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({
      save_settings: async () => {
        throw new Error("disk full");
      },
    });
    render(<SettingsPanel />);

    const scrollback = screen.getByLabelText("Scrollback buffer (KB)");
    act(() => {
      fireEvent.change(scrollback, { target: { value: "512" } });
    });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });

    await screen.findByText("Error: disk full");
    expect(screen.getByText("Unsaved changes")).toBeVisible();
  });

  it("stays on Save instead of flashing a saved state", async () => {
    useStore.setState({ settingsOpen: true });
    let resolveSave: (() => void) | undefined;
    mockInvoke({
      save_settings: () =>
        new Promise<unknown>((resolve) => {
          resolveSave = () => resolve(undefined);
        }),
    });
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    // In flight: the label says so and the button is disabled, which is the
    // only motion left now that the pop/tint/shake animations are gone.
    expect(await screen.findByText("Saving…")).toBeVisible();
    expect(screen.getByRole("button", { name: /saving/i })).toBeDisabled();

    resolveSave?.();
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled(),
    );
    // No lingering "Saved" — there is nothing between idle and the next edit.
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
  });

  it("saves on Ctrl/Cmd+S, including from inside a field", async () => {
    useStore.setState({ settingsOpen: true });
    const save = vi.fn(async () => undefined);
    mockInvoke({ save_settings: save });
    render(<SettingsPanel />);

    // Scrollback (unlike the font sizes, which go through SessionManager) is
    // a plain field written straight into the settings blob.
    const scrollback = screen.getByLabelText("Scrollback buffer (KB)");
    act(() => {
      fireEvent.change(scrollback, { target: { value: "512" } });
    });
    fireEvent.keyDown(scrollback, { key: "s", ctrlKey: true });

    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(useStore.getState().settings.scrollback_kb).toBe(512);
  });

  it("saves on Cmd+S too", async () => {
    useStore.setState({ settingsOpen: true });
    const save = vi.fn(async () => undefined);
    mockInvoke({ save_settings: save });
    render(<SettingsPanel />);

    fireEvent.keyDown(window, { key: "s", metaKey: true });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  });

  it("doesn't save from under the shortcuts sheet", async () => {
    useStore.setState({ settingsOpen: true, shortcutsOpen: true });
    const save = vi.fn(async () => undefined);
    mockInvoke({ save_settings: save });
    render(<SettingsPanel />);

    fireEvent.keyDown(window, { key: "s", metaKey: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(save).not.toHaveBeenCalled();
  });

  it("shows the error message when a save fails", async () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({
      save_settings: async () => {
        throw new Error("disk full");
      },
    });
    render(<SettingsPanel />);

    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    // The error message is the feedback; the Save button no longer animates.
    expect(await screen.findByText("Error: disk full")).toBeVisible();
  });

  // DEV-10: the diagnostics control used to be `ghost` (no border, no hover
  // fill) with the icon flush against its label, so it read as body text.
  it("renders Copy diagnostics as a bordered button with a spaced icon", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    act(() => {
      fireEvent.click(screen.getByRole("link", { name: "Power" }));
    });
    const button = screen.getByRole("button", {
      name: /copy diagnostics/i,
      hidden: true,
    });
    expect(button).not.toHaveClass("ghost");
    expect(button).toHaveClass(styles.diagnosticsButton);
    expect(button.querySelector("svg")).toHaveClass(styles.diagnosticsIcon);
  });

  it("lists every section on one page, marking the one in view", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    // One scrolling page: General's fields and Integrations' are
    // both rendered, rather than one section swapped in at a time.
    expect(screen.getByLabelText("Worktrees root")).toBeVisible();
    expect(screen.getByLabelText("Linear API key")).toBeVisible();
    expect(screen.getByRole("link", { name: "General" })).toHaveAttribute(
      "aria-current",
      "location",
    );

    act(() => {
      fireEvent.click(screen.getByRole("link", { name: "Integrations" }));
    });

    expect(screen.getByRole("link", { name: "Integrations" })).toHaveAttribute(
      "aria-current",
      "location",
    );
    expect(screen.getByRole("link", { name: "General" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("filters fields across every section while searching", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    const input = screen.getByLabelText("Search settings");
    act(() => {
      fireEvent.change(input, { target: { value: "linear" } });
    });

    // A hit on Advanced shows even though General is the selected page.
    expect(screen.getByLabelText("Linear API key")).toBeVisible();
    expect(screen.getByLabelText("Worktrees root")).not.toBeVisible();
    // The match is highlighted in the searchable label.
    expect(screen.getByText("Linear", { selector: "mark" })).toBeVisible();
  });

  it("says so when no setting matches", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    const input = screen.getByLabelText("Search settings");
    act(() => {
      fireEvent.change(input, { target: { value: "no-such-setting" } });
    });

    expect(screen.getByText(/No settings match/)).toBeVisible();
  });

  it("measures only its own fields when deciding whether anything matched", () => {
    useStore.setState({ settingsOpen: true });
    // The visibility marker is a plain attribute, so the measurement is scoped
    // to the form: a stray element carrying it elsewhere in the document must
    // not keep a heading alive or hide the no-match note.
    const stray = document.createElement("div");
    stray.dataset.settingsField = "stray";
    document.body.appendChild(stray);
    render(<SettingsPanel />);

    act(() => {
      fireEvent.change(screen.getByLabelText("Search settings"), {
        target: { value: "no-such-setting" },
      });
    });

    expect(screen.getByText(/No settings match/)).toBeVisible();
    stray.remove();
  });

  it("names each checkbox by its row's setting name", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    // The row's name is the checkbox's accessible name; the hint under it is
    // explanation, not a second name.
    expect(
      screen.getByRole("checkbox", { name: "Desktop notification" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: "Dock badge" }),
    ).toBeInTheDocument();
  });

  it("finds the Dock badge setting by a keyword that isn't in its label", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    act(() => {
      fireEvent.change(screen.getByLabelText("Search settings"), {
        target: { value: "macos" },
      });
    });

    expect(screen.getByLabelText("Dock badge")).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Notifications" }),
    ).toBeVisible();
  });

  it("saves the Dock badge toggle, saves and round-trips", async () => {
    useStore.setState({ settingsOpen: true });
    mockInvoke({ save_settings: async () => undefined });
    render(<SettingsPanel />);

    const badge = screen.getByRole("checkbox", { name: "Dock badge" });
    expect(badge).toBeChecked();
    fireEvent.click(badge);
    fireEvent.click(screen.getByText("Save"));
    await vi.waitFor(() => {
      const call = vi
        .mocked(invoke)
        .mock.calls.find(([cmd]) => cmd === "save_settings");
      if (!call) throw new Error("save_settings was never called");
      const { settings } = call[1] as {
        settings: { dock_badge_enabled: boolean };
      };
      expect(settings.dock_badge_enabled).toBe(false);
    });
  });

  it("points each section link at its own section", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    for (const [link, section] of [
      ["General", "settings-section-general"],
      ["Agent", "settings-section-agent"],
      ["Notifications", "settings-section-notifications"],
      ["Workflow", "settings-section-workflow"],
      ["Power", "settings-section-power"],
      ["Integrations", "settings-section-integrations"],
      ["Diagnostics", "settings-section-diagnostics"],
    ] as const) {
      expect(screen.getByRole("link", { name: link })).toHaveAttribute(
        "href",
        `#${section}`,
      );
      expect(document.getElementById(section)).not.toBeNull();
    }
  });

  it("focuses the search field on open, so it's usable without a mouse", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    expect(screen.getByLabelText("Search settings")).toHaveFocus();
  });

  it("sits the search field right of the title", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    const pill = screen.getByLabelText("Search settings").closest("search");
    expect(pill).toHaveClass(styles.search);
  });

  it("hides headings whose settings all filtered out", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    act(() => {
      fireEvent.change(screen.getByLabelText("Search settings"), {
        target: { value: "harness" },
      });
    });

    // The one matching setting's section shows its title; every other
    // section's card is hidden outright, so its title isn't standing over an
    // empty panel.
    expect(screen.getByRole("heading", { name: "Agent" })).toBeVisible();
    for (const other of ["General", "Workflow", "Power", "Diagnostics"]) {
      expect(
        screen.queryByRole("heading", { name: other }),
      ).not.toBeInTheDocument();
    }
  });

  it("doesn't match a setting on a word from another setting's hint", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    act(() => {
      fireEvent.change(screen.getByLabelText("Search settings"), {
        target: { value: "harness" },
      });
    });

    // "Harness" is the only label that contains the word; other settings stay
    // filtered out rather than surfacing through words in neighbouring hints.
    expect(screen.getByLabelText("Harness")).toBeVisible();
    const worktreesRoot = [
      ...document.querySelectorAll("[data-settings-field]"),
    ].filter(
      (f) =>
        f.querySelector(`.${styles.fieldName}`)?.textContent ===
        "Worktrees root",
    );
    expect(worktreesRoot).toHaveLength(1);
    expect(worktreesRoot[0]).toHaveAttribute("hidden");
  });

  it("names each workflow toggle by its setting, with the sentence as its hint", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    expect(
      screen.getByRole("checkbox", { name: "Co-author trailer" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        'Add "Co-Authored-By: Corral" to commits the agent creates',
      ),
    ).not.toBeInTheDocument();
  });

  it("shows the backend's co-author trailer in the hint", async () => {
    // The hint reads the trailer from `platform_defaults` rather than
    // hardcoding the address, so it can't drift from the onboarding prompt
    // that actually tells agents what to emit.
    mockInvoke({
      platform_defaults: async () => ({
        ...PLATFORM_DEFAULTS,
        co_author_trailer: "Co-Authored-By: Test <test@example.com>",
      }),
    });
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    await vi.waitFor(() => {
      expect(
        screen.getByText(
          "Adds Co-Authored-By: Test <test@example.com> to agent commits.",
        ),
      ).toBeInTheDocument();
    });
  });

  it("picks the sound, or none, from one dropdown", async () => {
    useStore.setState((s) => ({
      settingsOpen: true,
      settings: { ...s.settings, sound_enabled: true, sound_choice: "moo" },
    }));
    mockInvoke({ save_settings: async () => undefined });
    render(<SettingsPanel />);

    const picker = screen.getByRole("combobox", { name: "Sound" });
    expect(picker).toHaveValue("moo");
    // No separate on/off checkbox beside it.
    expect(
      screen.queryByRole("checkbox", { name: /sound/i }),
    ).not.toBeInTheDocument();

    // "None" turns sound off but keeps the last choice, so picking a sound
    // again later doesn't fall back to the default.
    act(() => {
      fireEvent.change(picker, { target: { value: "none" } });
    });
    expect(
      screen.getByRole("button", { name: "Preview this sound" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(useStore.getState().settings.sound_enabled).toBe(false),
    );
    expect(useStore.getState().settings.sound_choice).toBe("moo");
  });

  it("shows the CLI link row on macOS and hides it elsewhere", async () => {
    mockInvoke({
      platform_defaults: async () => MACOS_DEFAULTS,
      cli_link_status: async () => ({
        supported: true,
        target: "/Applications/Corral.app/Contents/MacOS/corral",
        link: "/usr/local/bin/corral",
        state: "linked",
        current_target: "/Applications/Corral.app/Contents/MacOS/corral",
        foreign_rm_command: null,
        can_install: false,
        sudo_command:
          "sudo mkdir -p /usr/local/bin && sudo ln -sf /Applications/Corral.app/Contents/MacOS/corral /usr/local/bin/corral",
      }),
    });
    useStore.setState({ settingsOpen: true });
    const { unmount } = render(<SettingsPanel />);
    expect(await screen.findByText("On your PATH")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Command-line tool" }),
    ).toBeInTheDocument();
    unmount();

    // Linux (or any platform without the action): no row, no probe.
    vi.mocked(invoke).mockReset();
    mockInvoke({ platform_defaults: async () => PLATFORM_DEFAULTS });
    render(<SettingsPanel />);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("platform_defaults", undefined),
    );
    expect(
      screen.queryByRole("heading", { name: "Command-line tool" }),
    ).not.toBeInTheDocument();
    expect(
      vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "cli_link_status"),
    ).toBe(false);
  });

  it("opens directly on the deep-linked section", async () => {
    useStore.setState({ settingsOpen: true, settingsSection: "github" });
    render(<SettingsPanel />);

    // The jump waits a frame for layout, then marks Integrations current.
    await vi.waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Integrations" }),
      ).toHaveAttribute("aria-current", "location"),
    );
    // The request is a one-shot: the form consumes it, so the next open of
    // Settings starts at the top.
    expect(useStore.getState().settingsSection).toBeNull();
  });
  it("follows the scroll position when marking the current section", async () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    // jsdom has no layout: give the pane and the sections a vertical order by
    // hand, then drive the scroll the effect listens for.
    const pane = document.getElementById("settings-pane") as HTMLElement;
    const sections = [
      ...document.querySelectorAll<HTMLElement>('[id^="settings-section-"]'),
    ];
    const paneRect = vi
      .spyOn(pane, "getBoundingClientRect")
      .mockReturnValue({ top: 0 } as DOMRect);
    vi.spyOn(pane, "scrollHeight", "get").mockReturnValue(3000);
    vi.spyOn(pane, "clientHeight", "get").mockReturnValue(800);

    // Section N sits 400px below the one above it, and scrolling moves every
    // section up by the scroll offset — which is what the effect compares.
    for (const [i, el] of sections.entries()) {
      vi.spyOn(el, "getBoundingClientRect").mockImplementation(
        () => ({ top: i * 400 - pane.scrollTop }) as DOMRect,
      );
    }

    /** Scroll the pane and wait for the effect's rAF measurement. */
    const scrollTo = (top: number) => {
      Object.defineProperty(pane, "scrollTop", {
        configurable: true,
        value: top,
      });
      fireEvent.scroll(pane);
    };

    // At the top the first section is current, whatever its offset.
    scrollTo(0);
    await vi.waitFor(() =>
      expect(screen.getByRole("link", { name: "General" })).toHaveAttribute(
        "aria-current",
        "location",
      ),
    );

    // Scrolled past Agent's top (one section down): Agent is current, and it
    // is the only one.
    scrollTo(400);
    await vi.waitFor(() =>
      expect(screen.getByRole("link", { name: "Agent" })).toHaveAttribute(
        "aria-current",
        "location",
      ),
    );
    expect(screen.getByRole("link", { name: "General" })).not.toHaveAttribute(
      "aria-current",
    );

    paneRect.mockRestore();
  });

  it("lands a jumped-to heading below the sticky header, not under it", () => {
    useStore.setState({ settingsOpen: true });
    const { container } = render(<SettingsPanel />);

    const pane = document.getElementById("settings-pane") as HTMLElement;
    const header = container.querySelector(".settings-header") as HTMLElement;
    const agent = document.getElementById(
      "settings-section-agent",
    ) as HTMLElement;
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({
      top: 0,
    } as DOMRect);
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue({
      bottom: 64,
    } as DOMRect);
    vi.spyOn(agent, "getBoundingClientRect").mockReturnValue({
      top: 500,
    } as DOMRect);
    const scroll = vi.spyOn(pane, "scrollTo");

    act(() => {
      fireEvent.click(screen.getByRole("link", { name: "Agent" }));
    });

    // 500 − 64 (header) − SECTION_TOP_GAP (12)
    expect(scroll).toHaveBeenCalledWith({ top: 424, behavior: "smooth" });
  });

  it("holds a clamped jump's highlight until the page next scrolls", async () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    const pane = document.getElementById("settings-pane") as HTMLElement;
    const sections = [
      ...document.querySelectorAll<HTMLElement>('[id^="settings-section-"]'),
    ];
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({
      top: 0,
    } as DOMRect);
    for (const [i, el] of sections.entries()) {
      vi.spyOn(el, "getBoundingClientRect").mockImplementation(
        () => ({ top: i * 400 - pane.scrollTop }) as DOMRect,
      );
    }
    // A plain scroll: no wheel, key or pointer event. Script, a scrollbar
    // drag and a resize all look like this, so release can't depend on input.
    const scrollTo = (top: number) => {
      Object.defineProperty(pane, "scrollTop", {
        configurable: true,
        value: top,
      });
      fireEvent.scroll(pane);
    };
    /** Longer than the settle period (`JUMP_SETTLE_MS`, 150ms). */
    const settle = () => new Promise((r) => setTimeout(r, 200));
    const integrations = screen.getByRole("link", { name: "Integrations" });

    // Integrations can't reach the header (the page ends first): the jump's
    // scroll stops at the bottom, 1600, where Power's heading (4 × 400) sits
    // at the edge and Integrations' (5 × 400) is still 400px down. Without
    // the hold the spy would highlight Power here; with it, Integrations
    // stays highlighted through the animation and after it comes to rest.
    act(() => {
      fireEvent.click(integrations);
    });
    scrollTo(1500);
    // Still inside the settle window: these events are the jump animating,
    // not the reader, so they must not hand the highlight back yet. Without
    // this assertion the test passes whether or not the settle check exists.
    scrollTo(1600);
    expect(integrations).toHaveAttribute("aria-current", "location");
    await act(settle);
    expect(integrations).toHaveAttribute("aria-current", "location");

    // The next scroll after that, from anything, hands the highlight back.
    scrollTo(400);
    await vi.waitFor(() =>
      expect(screen.getByRole("link", { name: "Agent" })).toHaveAttribute(
        "aria-current",
        "location",
      ),
    );
  });

  it("settles a jump that doesn't move the page at all", async () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    const pane = document.getElementById("settings-pane") as HTMLElement;
    const sections = [
      ...document.querySelectorAll<HTMLElement>('[id^="settings-section-"]'),
    ];
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({
      top: 0,
    } as DOMRect);
    for (const [i, el] of sections.entries()) {
      vi.spyOn(el, "getBoundingClientRect").mockImplementation(
        () => ({ top: i * 400 - pane.scrollTop }) as DOMRect,
      );
    }
    const scrollTo = (top: number) => {
      Object.defineProperty(pane, "scrollTop", {
        configurable: true,
        value: top,
      });
      fireEvent.scroll(pane);
    };

    // Already at the bottom: the jump fires no scroll event at all, so the
    // settle period has to start from the click, or the hold never ends.
    act(() => {
      fireEvent.click(screen.getByRole("link", { name: "Integrations" }));
    });
    await act(() => new Promise((r) => setTimeout(r, 200)));
    scrollTo(400);
    await vi.waitFor(() =>
      expect(screen.getByRole("link", { name: "Agent" })).toHaveAttribute(
        "aria-current",
        "location",
      ),
    );
  });

  it("marks a clicked section current without waiting for a scroll", () => {
    useStore.setState({ settingsOpen: true });
    render(<SettingsPanel />);

    act(() => {
      fireEvent.click(screen.getByRole("link", { name: "Power" }));
    });

    // The click path sets the section itself; no scroll event involved.
    expect(screen.getByRole("link", { name: "Power" })).toHaveAttribute(
      "aria-current",
      "location",
    );
  });
});

describe("scrollTopToReveal", () => {
  const box = { top: 100, bottom: 200 };

  it("leaves the scroll alone when the row is already visible", () => {
    expect(scrollTopToReveal(box, { top: 150, bottom: 170 }, 40)).toBe(40);
  });

  it("scrolls down by how far the row's bottom pokes past the box", () => {
    // Row 220..240 under a box ending at 200: 40px past, so 40 more scroll.
    expect(scrollTopToReveal(box, { top: 220, bottom: 240 }, 0)).toBe(40);
  });

  it("scrolls up by how far the row's top sits above the box", () => {
    // Row at 60..80 above a box starting at 100: 40px up, from scroll 90.
    expect(scrollTopToReveal(box, { top: 60, bottom: 80 }, 90)).toBe(50);
  });

  it("clamps at zero rather than going negative", () => {
    expect(scrollTopToReveal(box, { top: 10, bottom: 30 }, 5)).toBe(0);
  });
});
