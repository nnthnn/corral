import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearToasts,
  dismissToast,
  resumeToasts,
  showError,
  showInfo,
  showSuccess,
  showWarning,
} from "../lib/toasts";
import { useStore } from "../store";
import { ToastHost } from "./ToastHost";

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn(async () => {}),
}));

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
});

afterEach(() => {
  resumeToasts();
  clearToasts();
});

describe("ToastHost", () => {
  it("renders nothing with no toasts", () => {
    const { container } = render(<ToastHost />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the title and line, and errors as alerts", () => {
    render(<ToastHost />);
    act(() => {
      showError({ title: "Couldn't push", detail: "Origin is ahead." });
      showInfo("Start the agent first");
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't pushOrigin is ahead.",
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Start the agent first",
    );
  });

  it("names the worktree only when it isn't the selected one", () => {
    useStore.setState({ selectedId: "corral/hulling" });
    render(<ToastHost />);
    act(() => {
      showError({ title: "Run didn't stop", subject: "corral/hulling" });
      showError({ title: "Run didn't stop", subject: "corral/shucking" });
    });
    expect(screen.queryByText("corral / hulling")).toBeNull();
    expect(screen.getByText("corral / shucking")).toBeInTheDocument();
  });

  it("keeps raw output behind a toggle, with a copy button", async () => {
    render(<ToastHost />);
    act(() =>
      showError({ title: "Merge didn't go through", output: "! [rejected]" }),
    );
    expect(screen.queryByText("! [rejected]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByText("! [rejected]")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(writeText).toHaveBeenCalledWith("! [rejected]");
    fireEvent.click(screen.getByRole("button", { name: "Hide details" }));
    expect(screen.queryByText("! [rejected]")).toBeNull();
  });

  it("runs the action and dismisses the toast", () => {
    const run = vi.fn();
    render(<ToastHost />);
    act(() =>
      showError({
        title: "Agent didn't start",
        action: { label: "Open Settings", run },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(run).toHaveBeenCalledOnce();
    expect(useStore.getState().toasts).toEqual([]);
  });

  it("moves into an open modal dialog, and back out when it closes", async () => {
    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    try {
      render(<ToastHost />);
      act(() => showError("Couldn't fetch the ticket"));
      expect(dialog).not.toContainElement(screen.getByRole("alert"));
      await act(async () => dialog.setAttribute("open", ""));
      expect(dialog).toContainElement(screen.getByRole("alert"));
      await act(async () => dialog.removeAttribute("open"));
      expect(dialog).not.toContainElement(screen.getByRole("alert"));
    } finally {
      dialog.remove();
    }
  });

  it("shows a warning as a status", () => {
    render(<ToastHost />);
    act(() => showWarning({ title: "Merged, but couldn't push" }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Merged, but couldn't push",
    );
  });

  it("goes back to Copy a moment after copying", async () => {
    vi.useFakeTimers();
    try {
      render(<ToastHost />);
      act(() => showError({ title: "x", output: "y" }));
      fireEvent.click(screen.getByRole("button", { name: "Show details" }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
      });
      act(() => screen.getByRole("button", { name: "Copy details" }).focus());
      expect(screen.getByRole("tooltip")).toHaveTextContent("Copied");
      act(() => vi.advanceTimersByTime(1500));
      expect(screen.getByRole("tooltip")).toHaveTextContent(/^Copy$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds again once the stack shrinks back to three", () => {
    render(<ToastHost />);
    act(() => {
      for (const n of [1, 2, 3, 4]) showError(`Error ${n}`);
    });
    fireEvent.click(screen.getByRole("button", { name: "1 earlier" }));
    act(() => dismissToast(useStore.getState().toasts[0].id));
    act(() => showError("Error 5"));
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    expect(
      screen.getByRole("button", { name: "1 earlier" }),
    ).toBeInTheDocument();
  });

  it("shows a repeat's count", () => {
    render(<ToastHost />);
    act(() => {
      showError("Couldn't fetch the failing log");
      showError("Couldn't fetch the failing log");
    });
    expect(screen.getByRole("alert")).toHaveTextContent("×2");
  });

  it("folds all but the newest three, and clears them all", () => {
    render(<ToastHost />);
    act(() => {
      for (const n of [1, 2, 3, 4, 5]) showError(`Error ${n}`);
    });
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual([
      "Error 3",
      "Error 4",
      "Error 5",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "2 earlier" }));
    expect(screen.getAllByRole("alert")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(useStore.getState().toasts).toEqual([]);
  });

  it("holds timed toasts while the pointer is over the stack", () => {
    vi.useFakeTimers();
    try {
      render(<ToastHost />);
      act(() => showSuccess("Copied"));
      fireEvent.mouseEnter(
        screen.getByRole("region", { name: "Notifications" }),
      );
      act(() => vi.advanceTimersByTime(10_000));
      expect(screen.getByRole("status")).toBeInTheDocument();
      fireEvent.mouseLeave(
        screen.getByRole("region", { name: "Notifications" }),
      );
      act(() => vi.advanceTimersByTime(4000));
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
