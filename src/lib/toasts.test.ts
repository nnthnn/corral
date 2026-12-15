import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import {
  clearToasts,
  dismissToast,
  errorText,
  pauseToasts,
  resumeToasts,
  showError,
  showInfo,
  showSuccess,
  showWarning,
} from "./toasts";

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.useFakeTimers();
});

afterEach(() => {
  resumeToasts();
  clearToasts();
  vi.useRealTimers();
});

const toasts = () => useStore.getState().toasts;

describe("showError", () => {
  it("pushes an error toast with its parts", () => {
    showError({
      title: "Couldn't push",
      detail: "Origin is ahead.",
      subject: "corral/hulling",
      output: new Error("! [rejected]"),
    });
    expect(toasts()).toEqual([
      expect.objectContaining({
        kind: "error",
        title: "Couldn't push",
        detail: "Origin is ahead.",
        subject: "corral/hulling",
        output: "! [rejected]",
        count: 1,
      }),
    ]);
  });

  it("takes a bare title", () => {
    showError("boom");
    expect(toasts()[0]).toMatchObject({ kind: "error", title: "boom" });
    expect(toasts()[0]).not.toHaveProperty("detail");
  });

  it("stays until dismissed", () => {
    showError("boom");
    vi.advanceTimersByTime(60_000);
    expect(toasts()).toHaveLength(1);
  });
});

describe("timed kinds", () => {
  it.each([
    [showSuccess, 4000],
    [showInfo, 6000],
    [showWarning, 8000],
  ] as const)("leave after their delay", (show, ms) => {
    show("note");
    vi.advanceTimersByTime(ms - 1);
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(toasts()).toHaveLength(0);
  });

  it("tags each with its kind", () => {
    showSuccess("a");
    showInfo("b");
    showWarning("c");
    expect(toasts().map((t) => t.kind)).toEqual(["success", "info", "warning"]);
  });
});

describe("pauseToasts", () => {
  it("holds the timers, then lets them run out from where they stopped", () => {
    showSuccess("yay");
    vi.advanceTimersByTime(3000);
    pauseToasts();
    vi.advanceTimersByTime(10_000);
    expect(toasts()).toHaveLength(1);
    resumeToasts();
    vi.advanceTimersByTime(999);
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(toasts()).toHaveLength(0);
  });

  it("starts a toast shown while paused on resume", () => {
    pauseToasts();
    showSuccess("yay");
    vi.advanceTimersByTime(10_000);
    expect(toasts()).toHaveLength(1);
    resumeToasts();
    vi.advanceTimersByTime(4000);
    expect(toasts()).toHaveLength(0);
  });
});

describe("folded toasts", () => {
  it("hold their time until they come back into view", () => {
    showSuccess("oldest");
    for (const n of [1, 2, 3]) showError(`Error ${n}`);
    // "oldest" folded away with nearly all its 4s left.
    vi.advanceTimersByTime(60_000);
    expect(toasts().map((t) => t.title)).toContain("oldest");
    dismissToast(toasts()[3].id);
    vi.advanceTimersByTime(3999);
    expect(toasts().map((t) => t.title)).toContain("oldest");
    vi.advanceTimersByTime(1);
    expect(toasts().map((t) => t.title)).not.toContain("oldest");
  });
});

describe("repeats", () => {
  it("counts the same toast instead of stacking it, and moves it last", () => {
    showError({ title: "Couldn't fetch", subject: "a/b", output: "502" });
    showError("Something else");
    showError({ title: "Couldn't fetch", subject: "a/b", output: "503" });
    expect(toasts().map((t) => [t.title, t.count])).toEqual([
      ["Something else", 1],
      ["Couldn't fetch", 2],
    ]);
    expect(toasts()[1].output).toBe("503");
  });

  it("restarts a timed toast's clock", () => {
    showSuccess("Copied");
    vi.advanceTimersByTime(3000);
    showSuccess("Copied");
    vi.advanceTimersByTime(3000);
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(toasts()).toHaveLength(0);
  });

  it("takes a repeat's action, dropping an earlier one", () => {
    showError({
      title: "Run didn't stop",
      action: { label: "Retry", run() {} },
    });
    showError({ title: "Run didn't stop", output: "busy" });
    expect(toasts()[0]).not.toHaveProperty("action");
    expect(toasts()[0].output).toBe("busy");
  });

  it("keeps toasts about different worktrees apart", () => {
    showError({ title: "Run didn't stop", subject: "a/one" });
    showError({ title: "Run didn't stop", subject: "a/two" });
    expect(toasts()).toHaveLength(2);
  });
});

describe("dismissToast", () => {
  it("removes only the toast with the matching id", () => {
    showError("first");
    showError("second");
    const [first, second] = toasts();
    dismissToast(first.id);
    expect(toasts().map((t) => t.id)).toEqual([second.id]);
  });

  it("stops a dismissed toast's timer from firing later", () => {
    showSuccess("a");
    expect(vi.getTimerCount()).toBe(1);
    dismissToast(toasts()[0].id);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("clearToasts", () => {
  it("removes every toast", () => {
    showError("a");
    showSuccess("b");
    clearToasts();
    expect(toasts()).toEqual([]);
  });
});

describe("errorText", () => {
  it("reads errors, strings and other values", () => {
    expect(errorText(new Error("boom"))).toBe("boom");
    expect(errorText("plain")).toBe("plain");
    expect(errorText({ code: 1 })).toBe('{"code":1}');
  });
});
