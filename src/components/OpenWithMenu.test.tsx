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
    render(<OpenWithMenu groups={groups} current={zed} onPick={() => {}} />);
    expect(
      screen.getByRole("button", { name: "Open in Zed" }),
    ).toBeInTheDocument();
  });

  it("launches the current choice from the main half", () => {
    const onPick = vi.fn();
    render(<OpenWithMenu groups={groups} current={zed} onPick={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: "Open in Zed" }));
    expect(onPick).toHaveBeenCalledWith(zed);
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
    render(<OpenWithMenu groups={groups} current={zed} onPick={onPick} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /VS Code/ }));
    expect(onPick).toHaveBeenCalledWith(groups[0].choices[1]);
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

  it("renders nothing with no current choice", () => {
    const { container } = render(
      <OpenWithMenu groups={groups} current={null} onPick={() => {}} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
