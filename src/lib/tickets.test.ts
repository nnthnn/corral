import { describe, expect, it } from "vitest";
import type { GithubCapability } from "../types";
import { ticketSourceFor } from "./tickets";

function cap(state: GithubCapability["state"]): GithubCapability {
  return {
    state,
    path: state === "ready" ? "/usr/bin/gh" : null,
    version: null,
    detail: state === "missing" ? "Install `gh`." : "",
    account: null,
  };
}

const key = { linear_api_key_set: true };
const noKey = { linear_api_key_set: false };

describe("ticketSourceFor", () => {
  it("uses Linear whenever a key is stored, even with a usable gh", () => {
    expect(ticketSourceFor(key, cap("ready"))).toEqual({ kind: "linear" });
    // Including with no capability answer yet: the Linear side needs no probe,
    // so a pending GitHub answer can't hold it back.
    expect(ticketSourceFor(key, null)).toEqual({ kind: "linear" });
  });

  it("uses GitHub by default", () => {
    expect(ticketSourceFor(noKey, cap("ready"))).toEqual({ kind: "github" });
  });

  it("explains a machine with no source instead of guessing", () => {
    // Each not-ready state carries its own sentence, so the picker can say
    // why rather than show an empty list.
    for (const [state, needle] of [
      ["missing", "`gh` CLI"],
      ["unauthenticated", "gh auth login"],
      ["broken", "The `gh` CLI can't run"],
      ["no_remote", "no GitHub remote"],
    ] as const) {
      const source = ticketSourceFor(noKey, cap(state));
      expect(source.kind).toBe("none");
      if (source.kind === "none") {
        expect(source.reason).toBe(state);
        expect(source.detail).toContain(needle);
      }
    }
  });

  it("treats an unprobed machine as none-for-now, not as broken", () => {
    const source = ticketSourceFor(noKey, null);
    expect(source.kind).toBe("none");
    if (source.kind === "none") {
      expect(source.reason).toBe("unknown");
      expect(source.detail).not.toBe("");
    }
  });
});
