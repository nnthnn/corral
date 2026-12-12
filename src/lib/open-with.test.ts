import { describe, expect, it } from "vitest";
import {
  EDITOR_CHOICES,
  openWithTargets,
  resolveOpenChoice,
  TERMINAL_CHOICES,
} from "./open-with";

describe("resolveOpenChoice", () => {
  it("prefers the remembered pick", () => {
    expect(resolveOpenChoice(EDITOR_CHOICES, "cursor", "zeditor")?.key).toBe(
      "cursor",
    );
  });

  it("falls back to the configured command when nothing is remembered", () => {
    // Someone who typed `code` into Settings should see VS Code on the button,
    // not the catalog's first entry.
    expect(resolveOpenChoice(EDITOR_CHOICES, "", "code")?.key).toBe("code");
  });

  it("ignores a remembered pick that is no longer offered", () => {
    expect(resolveOpenChoice(EDITOR_CHOICES, "emacs", "cursor")?.key).toBe(
      "cursor",
    );
  });

  it("falls back to the first choice for an unknown configured command", () => {
    expect(resolveOpenChoice(EDITOR_CHOICES, "", "some-editor")?.key).toBe(
      EDITOR_CHOICES[0].key,
    );
  });

  it("returns null for an empty catalog", () => {
    expect(resolveOpenChoice([], "zed", "zeditor")).toBeNull();
  });
});

describe("openWithTargets", () => {
  const settings = {
    editor_command: "zeditor",
    terminal_command: "ghostty",
    open_with_editor: "",
    open_with_terminal: "",
  };

  it("resolves both halves from settings", () => {
    expect(openWithTargets(settings)).toEqual({
      editor: EDITOR_CHOICES[0],
      terminal: TERMINAL_CHOICES[0],
    });
  });

  it("honours remembered picks over the configured commands", () => {
    expect(
      openWithTargets({
        ...settings,
        open_with_editor: "nvim",
        open_with_terminal: "terminal",
      }),
    ).toEqual({
      editor: EDITOR_CHOICES[3],
      terminal: TERMINAL_CHOICES[4],
    });
  });
});
