import { describe, expect, it } from "vitest";
import { matchSetting } from "./settings-search";

describe("matchSetting", () => {
  it("shows everything while the query is blank", () => {
    expect(matchSetting("Editor command", "")).toEqual({
      shown: true,
      matched: null,
    });
    expect(matchSetting("Editor command", "   ")).toEqual({
      shown: true,
      matched: null,
    });
  });

  it("matches case-insensitively and reports what matched", () => {
    expect(matchSetting("Linear API key", "api")).toEqual({
      shown: true,
      matched: "API",
    });
  });

  it("reports no match rather than an empty highlight", () => {
    expect(matchSetting("Harness", "linear")).toEqual({
      shown: false,
      matched: null,
    });
  });
});
