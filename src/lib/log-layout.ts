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
  /** How many more observer records the vouch covers: one toggle can be
   * reported twice (the browser may sample the reflow mid-way). */
  remaining: number;
};

export class LogLayout {
  /** TS `private` rather than `#`: this repo's build/lint config doesn't use
   * native private fields anywhere, and they'd need a separate target check. */
  private voucher: Voucher | null = null;

  /** Record that the next size change(s) are ours. Call *before* toggling
   * `log-wide`. The widened layout sizes itself (`max-content`), so there is
   * no expected width to pin — only "the next report is mine", once or twice,
   * since one reflow can arrive as two observer records. */
  vouch(records = 2): void {
    this.voucher = { remaining: records };
  }

  /** Forget any outstanding vouch — after the caller has refitted and sent the
   * PTY its new size. */
  settle(): void {
    this.voucher = null;
  }

  /** Classify one observed resize against the widened flag the observer will
   * act on: a vouched-for report keeps the layout (and refits it), anything
   * else means the box changed under us.
   *
   * A widened log goes back to the fitted layout, because the wide box no
   * longer belongs to the pane. An *already fitted* one is refitted too, not
   * ignored: refitting is also what re-measures the log once the class has
   * been applied and xterm has re-flowed, which is what makes a widened log's
   * scroll extent correct rather than one reflow behind. */
  classify(widened: boolean): LogResize {
    const voucher = this.voucher;
    if (voucher) {
      voucher.remaining -= 1;
      if (voucher.remaining <= 0) this.voucher = null;
      return { kind: "refit" };
    }
    return { kind: widened ? "leave-widened" : "refit" };
  }
}
