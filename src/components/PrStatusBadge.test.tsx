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
    [{ is_draft: true }, "draft"],
    [{ state: "open" }, "open"],
    [{ state: "merged" }, "merged"],
    [{ state: "closed" }, "closed"],
  ] as const)("renders %o as %s", (over, label) => {
    const { container } = render(<PrStatusBadge info={info(over)} />);
    expect(container.textContent).toBe(label);
  });

  it("renders a muted 'no PR' label when given no PR at all", () => {
    // Not a GitHub state, but the same chip shape — so a card can say the
    // question has no answer yet rather than showing nothing where a state
    // would be.
    const { container } = render(<PrStatusBadge info={null} />);
    expect(container.textContent).toBe("no PR");
    expect(container.firstElementChild).toHaveClass("pr-status-badge", "none");
  });

  it("uses the same branch-plus glyph as the sidebar's no-PR rows", () => {
    // `FeatureStatusIcon` draws `GitBranchPlus` for a worktree with no PR; the
    // chip must match rather than its own separate icon.
    const { container } = render(<PrStatusBadge info={null} />);
    expect(container.querySelector(".lucide-git-branch-plus")).not.toBeNull();
  });

  it("is a small outlined label, not a filled pill", () => {
    // It sits beside the PR number in a dense header. A rounded, filled chip
    // read as a button there; the state belongs in the text and a hairline.
    const { container } = render(
      <PrStatusBadge info={info({ state: "open" })} />,
    );
    const chip = container.firstElementChild as HTMLElement;
    expect(chip).toHaveClass("h-5", "text-[11px]", "border");
    // Not `border-current`: at full strength the state colour drew a heavy
    // saturated ring. The tint comes from the stylesheet's low-alpha mix.
    expect(chip).not.toHaveClass("border-current");
    expect(chip).toHaveClass("rounded-[3px]");
    expect(chip).not.toHaveClass("rounded-full");
    expect(chip).not.toHaveClass("text-sub");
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
