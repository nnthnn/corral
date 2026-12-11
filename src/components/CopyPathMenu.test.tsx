import { describe, expect, it } from "vitest";
import type { Worktree } from "../types";
import { copyChoices, joinPath } from "./CopyPathMenu";

const wt: Worktree = {
  project: "corral",
  feature: "hulling",
  slug: "hulling",
  branch: "feat/hulling",
  path: "/Users/me/corral/corral/hulling",
  status: null,
  has_resumable_session: false,
  note: "",
};

describe("copyChoices", () => {
  it("offers the relative and full spellings", () => {
    const values = copyChoices(wt, "src/main.rs").map((c) => c.value);
    expect(values).toEqual([
      "src/main.rs",
      "/Users/me/corral/corral/hulling/src/main.rs",
    ]);
  });

  it("still works without a worktree (relative only)", () => {
    const values = copyChoices(null, "src/main.rs").map((c) => c.value);
    expect(values).toEqual(["src/main.rs"]);
  });
});

describe("joinPath", () => {
  it("doesn't double the slash between root and relative path", () => {
    expect(joinPath("/a/b/", "c/d")).toBe("/a/b/c/d");
    expect(joinPath("/a/b", "/c/d")).toBe("/a/b/c/d");
    expect(joinPath("/a/b", "c/d")).toBe("/a/b/c/d");
  });
});
