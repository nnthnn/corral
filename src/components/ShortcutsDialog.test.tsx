import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useStore } from "../store";
import { ShortcutsDialog } from "./ShortcutsDialog";

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
});

const filter = () => screen.getByLabelText("Filter shortcuts");

describe("ShortcutsDialog", () => {
  it("opens with every group and the filter focused", () => {
    useStore.setState({ shortcutsOpen: true });
    render(<ShortcutsDialog />);
    for (const name of [
      "Worktrees",
      "Tabs",
      "Corral",
      "Run",
      "Agent terminal",
      "Diff and file",
    ]) {
      expect(screen.getByRole("region", { name })).toBeTruthy();
    }
    expect(document.activeElement).toBe(filter());
  });

  it("narrows to matching rows as you type", () => {
    useStore.setState({ shortcutsOpen: true });
    render(<ShortcutsDialog />);
    fireEvent.change(filter(), { target: { value: "palette" } });
    expect(screen.getByRole("region", { name: "Corral" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Worktrees" })).toBeNull();
    expect(screen.getByText("palette").tagName).toBe("MARK");
  });

  it("says so when nothing matches", () => {
    useStore.setState({ shortcutsOpen: true });
    render(<ShortcutsDialog />);
    fireEvent.change(filter(), { target: { value: "zebra" } });
    expect(screen.getByRole("status").textContent).toBe(
      "No shortcut matches “zebra”.",
    );
  });

  it("clears the filter when it opens again", () => {
    useStore.setState({ shortcutsOpen: true });
    render(<ShortcutsDialog />);
    fireEvent.change(filter(), { target: { value: "zebra" } });
    act(() => useStore.setState({ shortcutsOpen: false }));
    act(() => useStore.setState({ shortcutsOpen: true }));
    expect((filter() as HTMLInputElement).value).toBe("");
  });

  it("closes from its button", () => {
    useStore.setState({ shortcutsOpen: true });
    render(<ShortcutsDialog />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(useStore.getState().shortcutsOpen).toBe(false);
  });

  it("closes on Escape (the dialog's cancel event)", () => {
    useStore.setState({ shortcutsOpen: true });
    render(<ShortcutsDialog />);
    // jsdom has no native dialog Escape → cancel; dispatch what the browser
    // fires, and confirm the handler claims it itself rather than relying on
    // the default action.
    const dialog = document.getElementById("shortcuts-dialog") as HTMLElement;
    const cancel = new Event("cancel", { cancelable: true });
    fireEvent(dialog, cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(useStore.getState().shortcutsOpen).toBe(false);
  });
});
