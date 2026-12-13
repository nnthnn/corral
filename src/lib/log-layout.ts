/** Deciding what a resize of a log viewer's box *means*.
 *
 * The Run and Setup tabs are fitted to their pane with `FitAddon`, and the
 * same box also carries the `log-wide` class that Shift+click toggles (see
 * `attachHorizontalScroll`). Those two owners of one box collide: widening the
 * log is itself a box change, so a naive `ResizeObserver` sees the reflow it
 * just caused and "restores" the fitted layout — Shift+click undoes itself.
 *
 * This is that decision as a pure function, so it can be tested without a
 * layout engine (jsdom reports every box as 0×0, which is why the bug got
 * through the first time). The caller asks "what does this size change mean?",
 * acts on the answer, and the state lives in [`LogLayout`]. */

/** What the panel should do about one resize. */
export type LogResize =
  /** Refit the terminal (and tell the PTY) — the box is what we expect. */
  | { kind: "refit" }
  /** The widened layout no longer fits: restore the fitted one, then refit. */
  | { kind: "leave-widened" };

type Voucher = {
  /** The width the next report must have, or `"any"` when the widened layout
   * decides its own width (`max-content`: whatever the longest line needs). */
  width: number | "any";
  /** How many more observer records the vouch covers: leaving `max-content`
   * for `100%` reflows more than once. */
  remaining: number;
};

export class LogLayout {
  /** TS `private` rather than `#`: this repo's build/lint config doesn't use
   * native private fields anywhere, and they'd need a separate target check. */
  private voucher: Voucher | null = null;

  /** Record that the next size change is ours. Call *before* toggling
   * `log-wide`. Pass a width to pin it (the fitted layout coming back), or
   * `"any"` when the new layout sizes itself. `records` defaults to 2 because
   * the browser can report one reflow as two observer records. */
  vouch(width: number | "any", records = 2): void {
    this.voucher = {
      width: width === "any" ? "any" : Math.round(width),
      remaining: records,
    };
  }

  /** Forget any outstanding vouch — after the caller has refitted and sent the
   * PTY its new size. */
  settle(): void {
    this.voucher = null;
  }

  /** Classify one observed width change against the same widened flag the
   * observer will act on. */
  classify(width: number, widened: boolean): LogResize {
    const w = Math.round(width);
    const voucher = this.voucher;
    if (voucher) {
      if (voucher.width === "any" || Math.abs(w - voucher.width) <= 1) {
        voucher.remaining -= 1;
        if (voucher.remaining <= 0) this.voucher = null;
        return { kind: "refit" };
      }
      // A size we didn't vouch for while one is still outstanding: the pane
      // moved too, so the widened layout must go.
      this.voucher = null;
    }
    return { kind: widened ? "leave-widened" : "refit" };
  }
}
