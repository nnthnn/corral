import { invoke } from "@tauri-apps/api/core";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import { RemoveProjectDialog } from "./RemoveProjectDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const wt = (project: string, feature: string) => ({
  project,
  feature,
  slug: feature,
  branch: `feat/${feature}`,
  path: `/p/${feature}`,
  status: null,
  has_resumable_session: false,
  note: "",
});

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
});

describe("RemoveProjectDialog", () => {
  it("lists what leaves the sidebar, what's stopped, and what stays", () => {
    useStore.setState({
      removeProjectTarget: "hyprview",
      worktrees: [wt("hyprview", "a"), wt("hyprview", "b"), wt("corral", "c")],
      sessions: new Map([
        ["hyprview/a", { project: "hyprview", running: true }],
        ["corral/c", { project: "corral", running: true }],
      ]) as never,
    });
    render(<RemoveProjectDialog />);
    const removed = screen.getByRole("region", { name: "Removed" });
    expect(removed).toHaveTextContent(
      "hyprview leaves the sidebar, with its 2 worktrees",
    );
    expect(removed).toHaveTextContent("1 running agent is stopped first");
    expect(screen.getByRole("region", { name: "Kept" })).toHaveTextContent(
      "The repo, its worktrees and their branches, all on disk",
    );
  });
});
