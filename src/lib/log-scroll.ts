/** Natural-width layout for the read-only Run and Setup logs.
 *
 * The agent terminal is *fitted* to its pane: `FitAddon` reads the pane's box
 * and works out `cols` from it, and xterm **wraps** any line longer than that.
 * That's right for an interactive terminal, where the program is told
 * `$COLUMNS` and draws to it — but for a log you scroll back through it means
 * long lines break mid-URL and re-flow whenever the pane gets narrower or
 * wider.
 *
 * So the Run/Setup logs aren't fitted to the pane's *width* at all. The xterm
 * box is given the width its *content* needs — the longest line, in columns —
 * and the outer `.log-scroll` element does the panning through native
 * `overflow-x`: a trackpad swipe, Shift+wheel and the scrollbar all move the
 * whole view uniformly, the way any wide document scrolls. The terminal's
 * `$COLUMNS` follows the content too (the callers pass the layout's cols to
 * `resize_run` / `resize_provision`), so a program sees a terminal as wide as
 * its widest line and has no reason to wrap.
 *
 * The *height* is still the pane's: xterm fits as many rows as the pane is
 * tall, and a longer log scrolls vertically inside xterm's own viewport. The
 * two axes differ on purpose — xterm's viewport handles vertical scrollback
 * (with its own wheel handling and scrollbar), while horizontal panning is a
 * plain CSS scroll on the outer box, which xterm has no concept of. */
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { longestLineColumns } from "./log-text";

/** What `FitAddon.proposeDimensions()` reserves at the right of the box for
 * xterm's scrollbar (its `overviewRuler.width`, default 14). */
const FITTER_GUTTER = 14;

/** xterm's minimum column/row counts (see `@xterm/xterm`'s `MINIMUM_COLS` /
 * `MINIMUM_ROWS`). */
const MIN_COLS = 2;
const MIN_ROWS = 1;

export type NaturalLogOptions = {
  term: Terminal;
  fit: FitAddon;
  /** The element passed to `term.open()` — its width is ours to set. */
  box: HTMLElement;
  /** The outer `.log-scroll` element: its box is the pane's size, and it
   * owns the horizontal scrollbar. */
  scroller: HTMLElement;
  /** The retained text currently in the terminal. Read lazily: by the time a
   * re-layout runs, more output has usually arrived, and the width has to
   * cover *that*. */
  source: () => string;
  /** Called after a pass with the terminal's new size whenever it differs
   * from what the PTY was last told. */
  onResize: (rows: number, cols: number) => void;
};

/** A snapshot of everything the layout depends on. Two equal snapshots mean
 * xterm and the PTY already have the size this pass would ask for, so the
 * pass is a no-op. */
type LayoutKey = {
  cols: number;
  rows: number;
  cell: number;
  cellHeight: number;
  paddingX: number;
  paddingY: number;
};

export class NaturalLog {
  private disposed = false;
  /** The size last reported to the PTY — a layout pass leaves the PTY alone
   * when the answer hasn't moved (a pane resize that doesn't cross a cell
   * boundary, output that didn't widen anything). */
  private toldRows = 0;
  private toldCols = 0;
  /** The snapshot of the last completed pass (see [`LayoutKey`]). */
  private lastKey: LayoutKey | null = null;

  constructor(private readonly opts: NaturalLogOptions) {}

  /** Lay the log out for the pane's current size. Returns `false` when the
   * pane isn't measurable (a hidden tab measures 0×0) or xterm hasn't
   * measured its font yet: nothing is changed and a later call — the
   * ResizeObserver firing once the tab is shown, or after the font
   * is measured — does the work. Safe to call as often as you like: a pass
   * whose target has it unchanged costs a handful of arithmetic, no layout
   * reads and no xterm resize (so a streaming log doesn't force a reflow
   * per chunk). */
  apply(): boolean {
    if (this.disposed) return false;
    const { term, fit, box, scroller } = this.opts;
    if (scroller.clientWidth === 0 || scroller.clientHeight === 0) {
      return false;
    }
    let cell = cellWidth(term);
    let cellH = cellHeight(term);
    if (!cell || !cellH) {
      // A fresh terminal may not have measured its font yet; the pane fit is
      // what triggers that in xterm. It also wraps to the pane's width, which
      // the target size below immediately replaces when the content is wider.
      box.style.width = `${Math.max(0, scroller.clientWidth - boxPaddingX(box))}px`;
      fit.fit();
      cell = cellWidth(term);
      cellH = cellHeight(term);
      if (!cell || !cellH) return false;
    }

    const key = this.targetKey(cell, cellH);
    if (key && this.lastKey && sameKey(key, this.lastKey)) return true;

    // The box's *content* width that makes FitAddon propose `cols` columns.
    // Its formula (measured against xterm 6 / addon-fit 0.11) is:
    //   cols = floor((computedWidth - FITTER_GUTTER) / cell)
    // on the `content-box` box (see `.xterm-fit`) — padding is outside the
    // formula. `+ 1` absorbs the floor: `cell` is a float (canvas width /
    // cols), so an exact `cols * cell` could otherwise floor to `cols - 1`.
    // The inline `width` is that content width; the box's *outer* width,
    // which is what the scroller pans over, is this plus its padding (the
    // CSS box model adds it), so the right edge of the last column stays
    // inside the scroll extent.
    const width = Math.ceil(key.cols * cell) + FITTER_GUTTER + 1;
    box.style.width = `${width}px`;

    // The height is still the box's (the pane's): only width changed above.
    if (term.cols !== key.cols || term.rows !== key.rows) {
      term.resize(key.cols, key.rows);
    }
    if (key.rows !== this.toldRows || key.cols !== this.toldCols) {
      this.toldRows = key.rows;
      this.toldCols = key.cols;
      this.opts.onResize(key.rows, key.cols);
    }
    this.lastKey = key;
    return true;
  }

  /** What the layout should be for the current pane and content. `cols` is
   * the floored pane width vs. the content's natural width; `rows` comes
   * from the pane's height and the cell height. */
  private targetKey(cell: number, cellHeight: number): LayoutKey {
    const { box, scroller, source } = this.opts;
    const paddingX = boxPaddingX(box);
    const paddingY = boxPaddingY(box);
    const paneCols = Math.max(
      MIN_COLS,
      Math.floor((scroller.clientWidth - paddingX - FITTER_GUTTER) / cell),
    );
    const cols = Math.max(paneCols, longestLineColumns(source()));
    const rows = Math.max(
      MIN_ROWS,
      Math.floor((scroller.clientHeight - paddingY) / cellHeight),
    );
    return { cols, rows, cell, cellHeight, paddingX, paddingY };
  }

  dispose(): void {
    this.disposed = true;
  }
}

function sameKey(a: LayoutKey, b: LayoutKey): boolean {
  return (
    a.cols === b.cols &&
    a.rows === b.rows &&
    a.cell === b.cell &&
    a.cellHeight === b.cellHeight &&
    a.paddingX === b.paddingX &&
    a.paddingY === b.paddingY
  );
}

/** The box's horizontal padding in CSS px (`.xterm-fit`'s `px-2`) — what the
 * pane's inner width must lose before it becomes the box's content width.
 * Read from computed style so a future class change still works. */
function boxPaddingX(box: HTMLElement): number {
  const cs = getComputedStyle(box);
  return (
    (Number.parseFloat(cs.paddingLeft) || 0) +
    (Number.parseFloat(cs.paddingRight) || 0)
  );
}

/** Vertical padding (`py-1.5`), the height-side counterpart of
 * [`boxPaddingX`]. */
function boxPaddingY(box: HTMLElement): number {
  const cs = getComputedStyle(box);
  return (
    (Number.parseFloat(cs.paddingTop) || 0) +
    (Number.parseFloat(cs.paddingBottom) || 0)
  );
}

/** The terminal's CSS cell width. FitAddon knows it but doesn't expose it;
 * xterm's render service does, as `dimensions.css.cell.width` — the exact
 * value FitAddon divides by. */
function cellWidth(term: Terminal): number {
  // biome-ignore lint/suspicious/noExplicitAny: xterm exposes the cell size only on its internal render service
  const css = (term as any)?._core?._renderService?.dimensions?.css;
  const width = css?.cell?.width;
  if (typeof width === "number" && width > 0) return width;
  if (css?.canvas?.width > 0 && term.cols > 0) {
    return css.canvas.width / term.cols;
  }
  return 0;
}

/** Cell height, from the same internal dimensions as [`cellWidth`]. */
function cellHeight(term: Terminal): number {
  // biome-ignore lint/suspicious/noExplicitAny: xterm exposes the cell size only on its internal render service
  const css = (term as any)?._core?._renderService?.dimensions?.css;
  const height = css?.cell?.height;
  if (typeof height === "number" && height > 0) return height;
  if (css?.canvas?.height > 0 && term.rows > 0) {
    return css.canvas.height / term.rows;
  }
  return 0;
}
