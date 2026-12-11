import { beforeEach, describe, expect, it, vi } from "vitest";

const { close, invoke } = vi.hoisted(() => ({
  close: vi.fn(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({ close })),
}));
vi.mock("./tauri", () => ({ invoke }));

import { closeWindow, windowChromeKind } from "./window-chrome";

beforeEach(() => {
  close.mockReset().mockResolvedValue(undefined);
  invoke.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("windowChromeKind", () => {
  // The backend answers from `cfg!`, so the frontend must not re-derive the
  // platform itself — that is what made macOS draw an X over its lights.
  it("takes the backend's answer", async () => {
    invoke.mockResolvedValue("macos");
    expect(await windowChromeKind()).toBe("macos");
    expect(invoke).toHaveBeenCalledWith("window_chrome");
  });

  it("passes through 'none' and 'close-only'", async () => {
    invoke.mockResolvedValueOnce("none");
    expect(await windowChromeKind()).toBe("none");
    invoke.mockResolvedValueOnce("close-only");
    expect(await windowChromeKind()).toBe("close-only");
  });

  // `null`, not a guessed "close-only": a wrong guess disables the macOS
  // layout and draws the X, so an unanswered question must change nothing.
  it("is null on an unrecognised answer", async () => {
    invoke.mockResolvedValue("windows");
    expect(await windowChromeKind()).toBeNull();
    expect(console.warn).toHaveBeenCalled();
  });

  it("is null when the command fails", async () => {
    invoke.mockRejectedValue(new Error("no permission"));
    expect(await windowChromeKind()).toBeNull();
  });
});

describe("closeWindow", () => {
  it("calls Window.close", async () => {
    await closeWindow();
    expect(close).toHaveBeenCalled();
  });
});
