import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { PrInfo } from "../types";
import { PrStatusBadge, prStateKey } from "./PrStatusBadge";

const info = (over: Partial<PrInfo> = {}): PrInfo => ({
  number: 1,
  url: "https://example.com/pr/1",
  state: "open",
  is_draft: false,
  version: null,
  review_decision: "",
  ...over,
});

describe("prStateKey", () => {
  it("treats a draft as its own state even while open", () => {
    expect(prStateKey(info({ is_draft: true }))).toBe("draft");
    expect(prStateKey(info({ state: "open" }))).toBe("open");
  });
});

describe("PrStatusBadge", () => {
  it.each([
    [{ is_draft: true }, "Draft"],
    [{ state: "open" }, "Open"],
    [{ state: "merged" }, "Merged"],
    [{ state: "closed" }, "Closed"],
  ] as const)("renders %o as %s", (over, label) => {
    const { container } = render(<PrStatusBadge info={info(over)} />);
    expect(container.textContent).toBe(label);
  });

  it("renders a muted 'No PR yet' chip when given no PR at all", () => {
    // Not a GitHub state, but the same chip shape — so a card can say the
    // question has no answer yet rather than showing nothing where a state
    // would be.
    const { container } = render(<PrStatusBadge info={null} />);
    expect(container.textContent).toBe("No PR yet");
    expect(container.firstElementChild).toHaveClass("pr-status-badge", "none");
  });

  it("uses the same branch-plus glyph as the sidebar's no-PR rows", () => {
    // `FeatureStatusIcon` draws `GitBranchPlus` for a worktree with no PR; the
    // chip must match rather than its own separate icon.
    const { container } = render(<PrStatusBadge info={null} />);
    expect(container.querySelector(".lucide-git-branch-plus")).not.toBeNull();
  });

  it("is a compact 12px pill with no border", () => {
    // It sits beside a PR title in the hover card; at `text-sub` with a ring
    // it was the heaviest thing in that header.
    const { container } = render(
      <PrStatusBadge info={info({ state: "open" })} />,
    );
    const pill = container.firstElementChild as HTMLElement;
    expect(pill).toHaveClass("h-[22px]", "text-[12px]");
    expect(pill).not.toHaveClass("text-sub");
    expect(pill).not.toHaveClass("border");
  });

  it("carries the state as a class for the shared colour rules", () => {
    // `styles.css`'s `.pr-status-badge.<state>` rules do the tinting.
    const { container } = render(
      <PrStatusBadge info={info({ state: "merged" })} />,
    );
    expect(container.firstElementChild).toHaveClass(
      "pr-status-badge",
      "merged",
    );
  });
});
