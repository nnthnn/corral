import { beforeEach, describe, expect, it } from "vitest";
import { useStore } from "../store";
import { clearPaneError, reportPaneError } from "./pane-errors";

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
});

describe("reportPaneError", () => {
  it("keeps the error in its pane, without a toast while the pane is in view", () => {
    useStore.setState({ selectedId: "corral/a", activeTab: "setup" });
    reportPaneError("setup", "corral/a", {
      title: "Setup didn't stop",
      output: new Error("busy"),
      retry: "stop",
    });
    expect(useStore.getState().paneErrors.get("corral/a")).toEqual({
      setup: {
        kind: "error",
        title: "Setup didn't stop",
        output: "busy",
        retry: "stop",
      },
    });
    expect(useStore.getState().toasts).toEqual([]);
  });

  it("toasts as well when the pane is on another worktree", () => {
    useStore.setState({ selectedId: "corral/b", activeTab: "run" });
    reportPaneError("run", "corral/a", { kind: "warning", title: "x" });
    expect(useStore.getState().toasts).toEqual([
      expect.objectContaining({ kind: "warning", subject: "corral/a" }),
    ]);
  });
});

describe("reportPaneError, Changes pane", () => {
  it("counts the Changes pane in view whatever the tab, unless collapsed", () => {
    useStore.setState({ selectedId: "corral/a", activeTab: "agent" });
    reportPaneError("changes", "corral/a", { title: "x" });
    expect(useStore.getState().toasts).toEqual([]);
  });

  it("toasts while collapsed, and Show Changes opens it", () => {
    useStore.setState({
      selectedId: "corral/a",
      worktrees: [
        {
          project: "corral",
          feature: "a",
          slug: "a",
          branch: "feat/a",
          path: "/p",
          status: null,
          has_resumable_session: false,
          note: "",
        },
      ],
      settings: { ...useStore.getState().settings, changes_collapsed: true },
    });
    reportPaneError("changes", "corral/a", { title: "Couldn't merge the PR" });
    const [toast] = useStore.getState().toasts;
    expect(toast.action?.label).toBe("Show Changes");
    toast.action?.run();
    expect(useStore.getState().settings.changes_collapsed).toBe(false);
  });
});

describe("clearPaneError", () => {
  it("drops one pane's error, and the worktree's entry once empty", () => {
    useStore.setState({ selectedId: "corral/a", activeTab: "run" });
    reportPaneError("run", "corral/a", { title: "r" });
    useStore.setState({ activeTab: "setup" });
    reportPaneError("setup", "corral/a", { title: "s" });
    clearPaneError("run", "corral/a");
    expect(useStore.getState().paneErrors.get("corral/a")).toEqual({
      setup: expect.objectContaining({ title: "s" }),
    });
    clearPaneError("setup", "corral/a");
    expect(useStore.getState().paneErrors.has("corral/a")).toBe(false);
  });
});
