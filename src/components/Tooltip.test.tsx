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
  const btn = screen.getByRole("button", { name: "Refresh" });
  // The reference (and its hover/focus handlers) is the wrapping span.
  const trigger = btn.parentElement as Element;
  return { ...result, btn, trigger };
}

describe("Tooltip", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("does not put a native title on the trigger", () => {
    const { btn } = renderRefresh();
    expect(btn.getAttribute("title")).toBeNull();
  });

  it("shows the label in a tooltip role on hover", () => {
    const { trigger } = renderRefresh();
    hover(trigger, { afterDelay: true });
    expect(screen.getByRole("tooltip")).toHaveTextContent("Refresh");
  });

  it("does not render until the hover delay elapses", () => {
    const { trigger } = renderRefresh();
    hover(trigger, { afterDelay: false });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("renders just the trigger when the label is empty", () => {
    const { container } = render(
      <Tooltip label={null}>
        <Button aria-label="Refresh">R</Button>
      </Tooltip>,
    );
    // No wrapper span is added — the button is the only element.
    expect(container.firstElementChild).toBe(
      screen.getByRole("button", { name: "Refresh" }),
    );
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("preserves a ref passed to the trigger", () => {
    const ref = { current: null as HTMLButtonElement | null };
    render(
      <Tooltip label="Refresh">
        <button type="button" ref={ref} aria-label="Refresh">
          R
        </button>
      </Tooltip>,
    );
    expect(ref.current).toBeInstanceOf(HTMLButtonElement);
  });

  it("shows the tooltip on hover of a disabled trigger", () => {
    render(
      <Tooltip label="Can't do it yet">
        <Button disabled aria-label="Rebase">
          Rebase
        </Button>
      </Tooltip>,
    );
    const btn = screen.getByRole("button", { name: "Rebase" });
    // A disabled button swallows pointer events, so the tooltip is bound to
    // the wrapping span — hover that.
    hover(btn.parentElement as Element, { afterDelay: true });
    expect(screen.getByRole("tooltip")).toHaveTextContent("Can't do it yet");
  });
});
