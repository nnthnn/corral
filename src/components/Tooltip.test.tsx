import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

// The tooltip appears after a short hover delay; drive the clock so tests
// don't wait in real time.
const APPEAR_DELAY = 250;

/** Dispatch the pointer events Floating UI listens for, optionally letting
 * the open delay elapse. */
function hover(el: Element, { afterDelay }: { afterDelay: boolean }) {
  act(() => {
    el.dispatchEvent(
      new window.MouseEvent("mouseover", {
        bubbles: true,
        relatedTarget: null,
      }),
    );
    el.dispatchEvent(
      new window.MouseEvent("mouseenter", {
        bubbles: false,
        relatedTarget: null,
      }),
    );
    if (afterDelay) vi.advanceTimersByTime(APPEAR_DELAY + 10);
  });
}

function renderRefresh() {
  const result = render(
    <Tooltip label="Refresh">
      <Button aria-label="Refresh">R</Button>
    </Tooltip>,
  );
  return { ...result, btn: screen.getByRole("button", { name: "Refresh" }) };
}

describe("Tooltip", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("clones the trigger without adding a native title attribute", () => {
    const { btn } = renderRefresh();
    expect(btn.getAttribute("title")).toBeNull();
  });

  it("shows the label in a tooltip role on hover", () => {
    const { btn } = renderRefresh();
    hover(btn, { afterDelay: true });
    expect(screen.getByRole("tooltip")).toHaveTextContent("Refresh");
  });

  it("does not render until the hover delay elapses", () => {
    const { btn } = renderRefresh();
    hover(btn, { afterDelay: false });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("renders only the trigger (no wrapper) when the label is empty", () => {
    const { container } = render(
      <Tooltip label={null}>
        <Button aria-label="Refresh">R</Button>
      </Tooltip>,
    );
    // The trigger is rendered directly — no extra DOM wrapper element.
    expect(container.firstElementChild).toBe(
      screen.getByRole("button", { name: "Refresh" }),
    );
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
