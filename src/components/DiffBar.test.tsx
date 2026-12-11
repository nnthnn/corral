import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DiffBar, diffSegments } from "./DiffBar";

describe("diffSegments", () => {
  it("splits five segments by line count", () => {
    expect(diffSegments(10, 0)).toEqual({ green: 5, red: 0 });
    expect(diffSegments(0, 10)).toEqual({ green: 0, red: 5 });
    expect(diffSegments(1, 1)).toEqual({ green: 3, red: 2 });
  });

  it("never hides a side that changed at all", () => {
    // 1 deletion next to 400 additions would round to zero red segments and
    // read as "no deletions".
    const { green, red } = diffSegments(400, 1);
    expect(red).toBeGreaterThan(0);
    expect(green).toBeGreaterThan(0);
  });

  it("always accounts for every segment once there is any change", () => {
    for (const [a, r] of [
      [1, 0],
      [0, 1],
      [3, 7],
      [999, 1],
      [1, 999],
    ]) {
      const { green, red } = diffSegments(a, r);
      expect(green + red).toBe(5);
    }
  });

  it("draws nothing with no change", () => {
    expect(diffSegments(0, 0)).toEqual({ green: 0, red: 0 });
  });
});

describe("DiffBar", () => {
  function squares(added: number, removed: number) {
    const { container } = render(<DiffBar added={added} removed={removed} />);
    return Array.from(container.querySelectorAll("span > span")).map(
      (el) => el.className,
    );
  }

  it("renders five squares", () => {
    expect(squares(3, 1)).toHaveLength(5);
  });

  it("colours the green share first", () => {
    const classes = squares(10, 0);
    expect(classes.every((c) => c.includes("bg-success"))).toBe(true);
  });

  it("renders nothing for an unchanged diff", () => {
    const { container } = render(<DiffBar added={0} removed={0} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("is decorative — the numbers carry the meaning", () => {
    const { container } = render(<DiffBar added={2} removed={2} />);
    expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
  });
});
