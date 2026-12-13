import { describe, expect, it } from "vitest";
import { LogLayout } from "./log-layout";

describe("LogLayout (DEV-71)", () => {
  it("accepts the widened layout's own reflow instead of undoing it", () => {
    // The bug this exists for: widening changes the container's box, the
    // observer reports it, and a naive handler "restores" the fitted layout —
    // Shift+click undoes itself.
    const layout = new LogLayout();
    layout.vouch("any");
    expect(layout.classify(900, true)).toEqual({ kind: "refit" });
    // A single toggle can be reported twice; the second record is still ours.
    expect(layout.classify(900, true)).toEqual({ kind: "refit" });
  });

  it("leaves the widened layout when the pane itself resizes", () => {
    const layout = new LogLayout();
    // The vouch is spent on the widening…
    layout.vouch("any");
    layout.classify(900, true);
    layout.classify(900, true);
    // …so a later resize is a real one, and the wide layout no longer fits.
    expect(layout.classify(600, true)).toEqual({ kind: "leave-widened" });
  });

  it("leaves the widened layout when a resize arrives mid-vouch that isn't ours", () => {
    const layout = new LogLayout();
    layout.vouch(420, 2);
    expect(layout.classify(420, false)).toEqual({ kind: "refit" });
    // A second, different size while one record is still expected: the pane
    // moved too, so the wide layout must go. The voucher doesn't survive.
    expect(layout.classify(300, true)).toEqual({ kind: "leave-widened" });
    expect(layout.classify(300, true)).toEqual({ kind: "leave-widened" });
  });

  it("pins an exact width when the fitted layout comes back", () => {
    const layout = new LogLayout();
    layout.vouch(420, 1);
    expect(layout.classify(421, false)).toEqual({ kind: "refit" });
    // After the single vouch is used, only ordinary resizes remain.
    expect(layout.classify(500, false)).toEqual({ kind: "refit" });
    expect(layout.classify(500, true)).toEqual({ kind: "leave-widened" });
  });

  it("settle forgets an outstanding vouch", () => {
    const layout = new LogLayout();
    layout.vouch("any");
    layout.settle();
    expect(layout.classify(900, true)).toEqual({ kind: "leave-widened" });
  });
});
