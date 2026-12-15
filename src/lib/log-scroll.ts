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

export class NaturalLog {
  private disposed = false;
  /** The size last reported to the PTY — a layout pass leaves the PTY alone
   * when the answer hasn't moved (a pane resize that doesn't cross a cell
   * boundary, output that didn't widen anything). */
  private toldRows = 0;
  private toldCols = 0;

  constructor(private readonly opts: NaturalLogOptions) {}

  /** Lay the log out for the pane's current size. Returns `false` when the
   * pane isn't measurable (a hidden tab measures 0×0) or xterm hasn't
   * measured its font yet: nothing is changed and a later call — the
   * ResizeObserver firing once the tab is shown, or after the font
   * is measured — does the work. Safe to call as often as you like. */
  apply(): boolean {
    if (this.disposed) return false;
    const { term, fit, box, scroller, source } = this.opts;
    if (scroller.clientWidth === 0 || scroller.clientHeight === 0) {
      return false;
    }

    // Fill the pane the ordinary way first: this is what measures xterm's
    // cell grid on a fresh terminal (a zero-sized grid on the first frame
    // measures nothing) and gives us the pane's own column count to floor
    // against.
    box.style.width = `${Math.max(0, scroller.clientWidth - boxPadding(box))}px`;
    fit.fit();
    const pane = fit.proposeDimensions();
    const cell = cellWidth(term);
    if (!pane || !cell) return false;

    // The content's natural width. Never narrower than the pane: a short log
    // should still fill it (and leave xterm's viewport no dead gutter).
    const cols = Math.max(pane.cols, longestLineColumns(source()));

    // The box width that makes FitAddon propose `cols` columns. Its formula
    // (measured against xterm 6 / addon-fit 0.11) is:
    //   cols = floor((getComputedStyle(box).width - FITTER_GUTTER) / cell)
    // on the `content-box` box (see `.xterm-fit`), so `width` is the content
    // width — padding is outside it and doesn't enter the formula. `+ 1`
    // absorbs the floor: `cell` is a float (canvas width / cols), so an exact
    // `cols * cell` could otherwise floor to `cols - 1`.
    const width = Math.ceil(cols * cell) + FITTER_GUTTER + 1;
    // Always re-apply: the pane-measure step above just reset the inline
    // width to the pane's, even when `width` is the same as last pass.
    box.style.width = `${width}px`;

    // The height is still the box's (the pane's): only width changed above.
    // `proposeDimensions` now reads our width: cols comes out as `cols` and
    // rows as whatever the pane's height allows.
    const next = fit.proposeDimensions();
    if (!next) return false;
    if (term.cols !== next.cols || term.rows !== next.rows) {
      term.resize(next.cols, next.rows);
    }
    if (next.rows !== this.toldRows || next.cols !== this.toldCols) {
      this.toldRows = next.rows;
      this.toldCols = next.cols;
      this.opts.onResize(next.rows, next.cols);
    }
    return true;
  }

  dispose(): void {
    this.disposed = true;
  }
}

/** The box's horizontal padding in CSS px (see `.xterm-fit`'s `px-2`), which
 * the pane's inner width must lose before it becomes the box's content
 * width. Read from computed style so a test's stand-in or a future class
 * change still works. */
function boxPadding(box: HTMLElement): number {
  const cs = getComputedStyle(box);
  const l = Number.parseFloat(cs.paddingLeft) || 0;
  const r = Number.parseFloat(cs.paddingRight) || 0;
  return l + r;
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
