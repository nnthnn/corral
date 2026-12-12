import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  type OpenChoice,
  type OpenChoiceGroup,
  OpenWithMenu,
} from "./OpenWithMenu";

const groups: OpenChoiceGroup[] = [
  {
    kind: "editor",
    label: "Editor",
    choices: [
      { key: "zed", label: "Zed", command: "zeditor" },
      { key: "code", label: "VS Code", command: "code" },
    ],
  },
  {
    kind: "terminal",
    label: "Terminal",
    choices: [{ key: "ghostty", label: "Ghostty", command: "ghostty" }],
  },
];

const zed: OpenChoice = { key: "zed", label: "Zed", command: "zeditor" };

describe("OpenWithMenu", () => {
  it("names the main half after the current choice", () => {
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Open in Zed" }),
    ).toBeInTheDocument();
  });

  it("launches the current choice from the main half", () => {
    const onPick = vi.fn();
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={onPick}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open in Zed" }));
    expect(onPick).toHaveBeenCalledWith(zed, "editor");
  });

  it("lists every choice, grouped, and marks the current one", () => {
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={() => {}}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    expect(screen.getByText("Editor")).toBeInTheDocument();
    expect(screen.getByText("Terminal")).toBeInTheDocument();
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Zedcurrent",
      "VS Code",
      "Ghostty",
    ]);
    expect(items[0]).toHaveAttribute("aria-current", "true");
  });

  it("picks a different app from the menu and closes it", () => {
    const onPick = vi.fn();
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={onPick}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /VS Code/ }));
    expect(onPick).toHaveBeenCalledWith(groups[0].choices[1], "editor");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("distinguishes two apps that share a key but sit in different groups", () => {
    // A terminal-only current pick must not highlight an editor with the same
    // key, and vice versa.
    const overlap: OpenChoiceGroup[] = [
      {
        kind: "editor",
        label: "Editor",
        choices: [{ key: "terminal", label: "Terminal-ish", command: "x" }],
      },
      {
        kind: "terminal",
        label: "Terminal",
        choices: [{ key: "terminal", label: "Terminal", command: "Terminal" }],
      },
    ];
    render(
      <OpenWithMenu
        groups={overlap}
        current={{ key: "terminal", label: "Terminal", command: "Terminal" }}
        currentKind="terminal"
        onPick={() => {}}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    const items = screen.getAllByRole("menuitem");
    expect(items[0]).not.toHaveAttribute("aria-current");
    expect(items[1]).toHaveAttribute("aria-current", "true");
  });

  it("moves focus into the menu when it opens, so the arrow keys work", () => {
    // The arrow/Home/End/Enter handlers live on the floating div, and they only
    // fire if focus actually lands there. The rAF-based focus could silently
    // no-op against an unmounted portal, leaving every key press on the caret.
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={() => {}}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    const menu = screen.getByRole("menu");
    return vi.waitFor(() => expect(document.activeElement).toBe(menu));
  });

  it("moves the highlight with the arrow keys and picks with Enter", async () => {
    const onPick = vi.fn();
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={onPick}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    const menu = screen.getByRole("menu");
    await vi.waitFor(() => expect(document.activeElement).toBe(menu));

    // Opens on the current pick (Zed, index 0); Down once selects VS Code.
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "Enter" });

    expect(onPick).toHaveBeenCalledWith(groups[0].choices[1], "editor");
  });

  it("closes on Escape without picking", async () => {
    const onPick = vi.fn();
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={onPick}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    const menu = screen.getByRole("menu");
    await vi.waitFor(() => expect(document.activeElement).toBe(menu));
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("names the highlighted item to assistive tech while arrows move", async () => {
    // The highlight is visual only — DOM focus stays on the menu — so
    // `aria-activedescendant` is the only way a screen reader follows it.
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={() => {}}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    const menu = screen.getByRole("menu");
    await vi.waitFor(() => expect(document.activeElement).toBe(menu));

    const activeId = menu.getAttribute("aria-activedescendant");
    expect(activeId).toBeTruthy();
    expect(document.getElementById(activeId!)).toHaveTextContent("Zed");

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(
      document.getElementById(menu.getAttribute("aria-activedescendant")!),
    ).toHaveTextContent("VS Code");
  });

  it("keeps the items out of the Tab order, so Tab leaves the menu", () => {
    // The menu itself is the Tab stop and tracks the highlight with
    // `aria-activedescendant`; a menu of Tab stops would fight the arrows.
    render(
      <OpenWithMenu
        groups={groups}
        current={zed}
        currentKind="editor"
        onPick={() => {}}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    for (const item of screen.getAllByRole("menuitem")) {
      expect(item).toHaveAttribute("tabIndex", "-1");
    }
  });

  it("reports the group a menu pick came from, not the current one's", () => {
    // Regression: the caller derived the group from the choice's *key*, which
    // is wrong whenever a key is not unique to one group — here `dual` sits in
    // both, so the pick's group only survives if the menu passes it along.
    const dualEditor: OpenChoice = {
      key: "dual",
      label: "Dual (editor)",
      command: "dual-editor",
    };
    const dualTerminal: OpenChoice = {
      key: "dual",
      label: "Dual (terminal)",
      command: "dual-terminal",
    };
    const overlapping: OpenChoiceGroup[] = [
      { kind: "editor", label: "Editor", choices: [dualEditor] },
      { kind: "terminal", label: "Terminal", choices: [dualTerminal] },
    ];
    const onPick = vi.fn();
    render(
      <OpenWithMenu
        groups={overlapping}
        current={dualEditor}
        currentKind="editor"
        onPick={onPick}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Dual \(terminal\)/ }),
    );
    expect(onPick).toHaveBeenCalledWith(dualTerminal, "terminal");
  });

  it("reports the main half's own kind when it launches", () => {
    const onPick = vi.fn();
    const ghostty = groups[1].choices[0];
    render(
      <OpenWithMenu
        groups={groups}
        current={ghostty}
        currentKind="terminal"
        onPick={onPick}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open in Ghostty" }));
    expect(onPick).toHaveBeenCalledWith(ghostty, "terminal");
  });

  it("renders nothing with no current choice", () => {
    const { container } = render(
      <OpenWithMenu
        groups={groups}
        current={null}
        currentKind="editor"
        onPick={() => {}}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
