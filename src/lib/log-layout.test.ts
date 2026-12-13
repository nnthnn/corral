import { describe, expect, it } from "vitest";
import { LogLayout } from "./log-layout";

describe("LogLayout (DEV-71)", () => {
  it("accepts the widened layout's own reflow instead of undoing it", () => {
    // The bug this exists for: widening changes the container's box, the
    // observer reports it, and a naive handler "restores" the fitted layout —
    // Shift+click undoes itself.
    const layout = new LogLayout();
    layout.vouch();
    expect(layout.classify(true)).toEqual({ kind: "refit" });
    // A single toggle can be reported twice; the second record is still ours.
    expect(layout.classify(true)).toEqual({ kind: "refit" });
  });

  it("leaves the widened layout when the pane itself resizes", () => {
    const layout = new LogLayout();
    // The vouch is spent on the widening…
    layout.vouch();
    layout.classify(true);
    layout.classify(true);
    // …so a later resize is a real one, and the wide layout no longer fits.
    expect(layout.classify(true)).toEqual({ kind: "leave-widened" });
  });

  it("leaves the widened layout on a resize that arrives beyond the vouched records", () => {
    const layout = new LogLayout();
    layout.vouch(1);
    expect(layout.classify(true)).toEqual({ kind: "refit" });
    // The single expected record is used up; the next one is the pane moving.
    expect(layout.classify(true)).toEqual({ kind: "leave-widened" });
  });

  it("refits (without touching the layout) for an ordinary resize", () => {
    const layout = new LogLayout();
    expect(layout.classify(false)).toEqual({ kind: "refit" });
  });

  it("settle forgets an outstanding vouch", () => {
    const layout = new LogLayout();
    layout.vouch();
    layout.settle();
    expect(layout.classify(true)).toEqual({ kind: "leave-widened" });
  });
});
