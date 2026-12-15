import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NaturalLog } from "./log-scroll";

const CELL_WIDTH = 8;
const CELL_HEIGHT = 16;
const PADDING_X = 16;
const GUTTER = 14;

/** A terminal + fitter pair that models what xterm 6 + addon-fit 0.11 do:
 * `proposeDimensions` is `floor((contentWidth - 14) / cell)` columns and the
 * same against height, where `contentWidth` is the box's computed width (in
 * this `content-box` it excludes padding). */
function harness(pane: { width: number; height: number }) {
  const scroller = document.createElement("div");
  Object.defineProperty(scroller, "clientWidth", {
    configurable: true,
    get: () => pane.width,
  });
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    get: () => pane.height,
  });

  /** Inline width we give the box — content width, since it's content-box. */
  let contentWidth = 0;
  const style = {
    get width() {
      return contentWidth ? `${contentWidth}px` : "";
    },
    set width(v: string) {
      contentWidth = Number.parseFloat(v) || 0;
    },
    removeProperty(name: string) {
      if (name === "width") contentWidth = 0;
    },
  };
  const box = { style } as unknown as HTMLElement;

  const originalGetComputedStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = ((el: Element, ...rest: never[]) =>
    el === (box as unknown as Element)
      ? ({
          width: `${contentWidth}px`,
          paddingLeft: `${PADDING_X / 2}px`,
          paddingRight: `${PADDING_X / 2}px`,
          paddingTop: "0px",
          paddingBottom: "0px",
        } as CSSStyleDeclaration)
      : originalGetComputedStyle(el, ...rest)) as typeof getComputedStyle;

  let cols = 80;
  let rows = 24;
  const term = {
    get cols() {
      return cols;
    },
    get rows() {
      return rows;
    },
    _core: {
      _renderService: {
        dimensions: {
          css: {
            cell: { width: CELL_WIDTH, height: CELL_HEIGHT },
            canvas: { width: 0, height: 0 },
          },
        },
      },
    },
    resize: vi.fn((c: number, r: number) => {
      cols = c;
      rows = r;
    }),
  };
  const propose = () => ({
    cols: Math.max(2, Math.floor((contentWidth - GUTTER) / CELL_WIDTH)),
    rows: Math.max(1, Math.floor((pane.height - PADDING_X) / CELL_HEIGHT)),
  });
  const fit = {
    proposeDimensions: vi.fn(propose),
    fit: vi.fn(() => {
      const d = propose();
      term.resize(d.cols, d.rows);
    }),
  };

  const onResize = vi.fn();
  let source = "";
  const layout = new NaturalLog({
    term: term as unknown as Terminal,
    fit: fit as unknown as FitAddon,
    box,
    scroller,
    source: () => source,
    onResize,
  });
  return {
    layout,
    box,
    term,
    fit,
    /** The inline content width plus the box's horizontal padding. */
    outerWidth: () => contentWidth + PADDING_X,
    onResize,
    restore: () => {
      globalThis.getComputedStyle = originalGetComputedStyle;
    },
    setSource: (s: string) => {
      source = s;
    },
  };
}

describe("NaturalLog", () => {
  const restores: (() => void)[] = [];
  afterEach(() => {
    while (restores.length) restores.pop()?.();
  });
  function make(pane: { width: number; height: number }) {
    const h = harness(pane);
    restores.push(h.restore);
    return h;
  }

  it("does nothing while the pane measures zero (hidden tab)", () => {
    const h = make({ width: 0, height: 0 });
    expect(h.layout.apply()).toBe(false);
    expect(h.box.style.width).toBe("");
    expect(h.onResize).not.toHaveBeenCalled();
  });

  it("fills the pane when the content is narrower than it", () => {
    // 640px pane, 16px padding, 8px cells, 14px gutter -> 76 columns.
    const h = make({ width: 640, height: 400 });
    h.setSource("short line\n");
    expect(h.layout.apply()).toBe(true);
    expect(h.term.cols).toBe(76);
    // Content width for 76 columns: 76 * 8 + 14 + 1 = 623px; the outer box
    // (what the scroller pans) adds the 16px padding.
    expect(h.outerWidth()).toBe(623 + PADDING_X);
    expect(h.onResize).toHaveBeenCalledWith(25, 76);
  });

  it("widens the box and the terminal's cols to the longest line, without wrapping", () => {
    const h = make({ width: 640, height: 400 });
    h.setSource(`${"x".repeat(120)}\n`);
    expect(h.layout.apply()).toBe(true);
    expect(h.term.cols).toBe(120);
    expect(h.outerWidth()).toBe(120 * CELL_WIDTH + GUTTER + 1 + PADDING_X);
    expect(h.onResize).toHaveBeenLastCalledWith(25, 120);
  });

  it("shrinks back to the pane's width once the pane grows past the content", () => {
    const pane = { width: 640, height: 400 };
    const h = make(pane);
    h.setSource(`${"x".repeat(120)}\n`);
    h.layout.apply();
    expect(h.term.cols).toBe(120);

    pane.width = 1280;
    h.layout.apply();
    // (1280 - 16 - 14) / 8 = 156 columns, so the pane now wins.
    expect(h.term.cols).toBe(156);
    expect(h.outerWidth()).toBe(156 * CELL_WIDTH + GUTTER + 1 + PADDING_X);
  });

  it("does no fit, DOM write or resize on a pass whose target is unchanged", () => {
    const h = make({ width: 640, height: 400 });
    h.setSource(`${"x".repeat(120)}\n`);
    h.layout.apply();
    h.onResize.mockClear();
    h.term.resize.mockClear();
    h.fit.fit.mockClear();
    h.fit.proposeDimensions.mockClear();
    // The streaming-output path calls apply() on every chunk: same width,
    // same pane, same cells must be a pure arithmetic early-out.
    h.layout.apply();
    expect(h.onResize).not.toHaveBeenCalled();
    expect(h.fit.fit).not.toHaveBeenCalled();
    expect(h.fit.proposeDimensions).not.toHaveBeenCalled();
    expect(h.term.resize).not.toHaveBeenCalled();
    expect(h.term.cols).toBe(120);
    expect(h.outerWidth()).toBe(120 * CELL_WIDTH + GUTTER + 1 + PADDING_X);
  });

  it("re-lays out after a font change (a different cell size invalidates the early-out)", () => {
    const h = make({ width: 640, height: 400 });
    h.setSource(`${"x".repeat(120)}\n`);
    h.layout.apply();
    expect(h.term.cols).toBe(120);
    // A bigger font: 10×20 cells.
    h.term._core._renderService.dimensions.css.cell = {
      width: 10,
      height: 20,
    };
    h.layout.apply();
    // 120 cols * 10 + 14 + 1 + 16 padding.
    expect(h.outerWidth()).toBe(120 * 10 + GUTTER + 1 + PADDING_X);
    // 400px pane / 20px rows = 20 rows.
    expect(h.onResize).toHaveBeenLastCalledWith(20, 120);
  });

  it("follows new output that gets wider than everything so far", () => {
    const h = make({ width: 640, height: 400 });
    h.setSource("ok\n");
    h.layout.apply();
    expect(h.term.cols).toBe(76);
    h.setSource(`ok\n${"y".repeat(200)}\n`);
    h.layout.apply();
    expect(h.term.cols).toBe(200);
    // 400px pane / 16px rows = 25 rows.
    expect(h.onResize).toHaveBeenLastCalledWith(25, 200);
  });

  it("does not touch anything after dispose", () => {
    const h = make({ width: 640, height: 400 });
    h.layout.dispose();
    expect(h.layout.apply()).toBe(false);
    expect(h.box.style.width).toBe("");
  });
});
