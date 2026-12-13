import type { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachHorizontalScroll, type HorizontalScroll } from "./terminal";

/** A terminal stand-in that records what reaches the screen: `reset()` clears
 * it, `write()` appends. That's all `attachHorizontalScroll` uses, and it
 * lets the shifted/"show all" rendering be asserted without the real xterm
 * (which needs canvas). */
function fakeTerm() {
  let screen = "";
  return {
    get screen() {
      return screen;
    },
    reset: vi.fn(() => {
      screen = "";
    }),
    write: vi.fn((data: string) => {
      screen += data;
    }),
  };
}

describe("attachHorizontalScroll", () => {
  let hscroll: HorizontalScroll | null = null;

  afterEach(() => {
    hscroll?.dispose();
    hscroll = null;
    document.body.innerHTML = "";
  });

  function setup(source: () => string) {
    const container = document.createElement("div");
    container.className = "log-scroll";
    document.body.append(container);
    const term = fakeTerm();
    const vouch = vi.fn();
    const onLayout = vi.fn();
    hscroll = attachHorizontalScroll(
      term as unknown as Terminal,
      container,
      source,
      vouch,
      onLayout,
    );
    return { container, term, vouch, onLayout };
  }

  function shiftClick(el: HTMLElement) {
    el.dispatchEvent(
      new MouseEvent("click", { bubbles: true, shiftKey: true }),
    );
  }

  function wheel(el: HTMLElement, init: WheelEventInit) {
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, ...init }));
  }

  it("leaves plain vertical scrolling to xterm", () => {
    const { container, term } = setup(() => "hello world\n");
    wheel(container, { deltaY: 120 });
    expect(term.write).not.toHaveBeenCalled();
    expect(hscroll?.passthrough()).toBe(true);
  });

  it("shifts every line left on Shift+wheel, and restores it scrolling back", () => {
    const { container, term } = setup(() => "abcdefghijkl\n0123456789\n");
    wheel(container, { deltaY: 120, shiftKey: true });
    // One notch is `HORIZONTAL_SCROLL_COLUMNS` (8) columns.
    expect(term.screen).toContain("ijkl");
    expect(term.screen).not.toContain("abcdefgh");
    expect(term.screen).toContain("89");
    expect(hscroll?.passthrough()).toBe(false);

    wheel(container, { deltaY: -120, shiftKey: true });
    expect(term.screen).toContain("abcdefghijkl");
    expect(hscroll?.passthrough()).toBe(true);
  });

  it("treats a trackpad's horizontal delta as scrolling right", () => {
    const { container, term } = setup(() => "abcdefghijkl\n");
    wheel(container, { deltaX: 40 });
    expect(term.screen).toContain("ijkl");
  });

  it("does not shift past the start of the line", () => {
    const { container, term } = setup(() => "abc\n");
    wheel(container, { deltaY: -120, shiftKey: true });
    expect(term.write).not.toHaveBeenCalled();
    expect(term.screen).toBe("");
  });

  it("widens the log on Shift+click and restores the fitted view on the next click", () => {
    const { container } = setup(() => "a long line\n");
    shiftClick(container);
    expect(container.classList.contains("log-wide")).toBe(true);
    expect(hscroll?.widened()).toBe(true);
    shiftClick(container);
    expect(container.classList.contains("log-wide")).toBe(false);
    expect(hscroll?.widened()).toBe(false);
  });

  it("tells the panel its own reflow is expected, and refits after it", () => {
    // The widened layout changes the container's box, so the panel's
    // ResizeObserver would otherwise see a resize it didn't ask for and undo
    // the toggle (the bug this pair of callbacks exists for).
    const { container, vouch, onLayout } = setup(() => "a long line\n");
    shiftClick(container);
    expect(vouch).toHaveBeenCalledTimes(1);
    expect(onLayout).toHaveBeenCalledTimes(1);
    // …and on the way back too: leaving `max-content` reflows just the same.
    shiftClick(container);
    expect(vouch).toHaveBeenCalledTimes(2);
    expect(onLayout).toHaveBeenCalledTimes(2);
  });

  it("vouches again when a click outside closes the wide view", () => {
    const { container, vouch } = setup(() => "x\n");
    shiftClick(container);
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(container.classList.contains("log-wide")).toBe(false);
    expect(vouch).toHaveBeenCalledTimes(2);
  });

  it("leaves the wide view when the user clicks elsewhere", () => {
    const { container } = setup(() => "x\n");
    shiftClick(container);
    expect(container.classList.contains("log-wide")).toBe(true);
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(container.classList.contains("log-wide")).toBe(false);
  });

  it("rebuilds from the latest snapshot, so a shifted view keeps up with new output", () => {
    let source = "abcdefghijkl\n";
    const { container, term } = setup(() => source);
    wheel(container, { deltaY: 120, shiftKey: true });
    expect(term.screen).toContain("ijkl");
    source += "more output here\n";
    hscroll?.rebuild();
    // Both lines are re-rendered, each still shifted by 8 columns.
    expect(term.screen).toContain("ijkl");
    expect(term.screen).toContain("put here");
  });

  it("leaves an empty log alone rather than resetting it", () => {
    const { container, term } = setup(() => "");
    wheel(container, { deltaY: 120, shiftKey: true });
    expect(term.reset).not.toHaveBeenCalled();
  });
});
