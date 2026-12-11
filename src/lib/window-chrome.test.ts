import { beforeEach, describe, expect, it, vi } from "vitest";

const { isDecorated, close, invoke } = vi.hoisted(() => ({
  isDecorated: vi.fn(),
  close: vi.fn(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({ isDecorated, close })),
}));
vi.mock("./tauri", () => ({ invoke }));

import {
  closeWindow,
  needsCustomChrome,
  windowChromeKind,
} from "./window-chrome";

beforeEach(() => {
  isDecorated.mockReset();
  close.mockReset().mockResolvedValue(undefined);
  invoke.mockReset();
});

describe("windowChromeKind", () => {
  // The backend answers from `cfg!`, so the frontend must not re-derive the
  // platform itself — this is the regression that made macOS draw an X.
  it("takes the backend's answer, whatever the window reports", async () => {
    invoke.mockResolvedValue("macos");
    isDecorated.mockResolvedValue(false);
    expect(await windowChromeKind()).toBe("macos");
    expect(invoke).toHaveBeenCalledWith("window_chrome");
  });

  it("passes through 'none' and 'close-only'", async () => {
    invoke.mockResolvedValueOnce("none");
    expect(await windowChromeKind()).toBe("none");
    invoke.mockResolvedValueOnce("close-only");
    expect(await windowChromeKind()).toBe("close-only");
  });

  it("is 'close-only' on an answer it doesn't recognise", async () => {
    invoke.mockResolvedValue("something-new");
    expect(await windowChromeKind()).toBe("close-only");
  });

  it("is 'close-only' when the command fails", async () => {
    invoke.mockRejectedValue(new Error("no permission"));
    expect(await windowChromeKind()).toBe("close-only");
  });
});

describe("needsCustomChrome", () => {
  it("is false for macOS's overlay title bar — the traffic lights close it", async () => {
    invoke.mockResolvedValue("macos");
    expect(await needsCustomChrome()).toBe(false);
  });

  it("is true when nothing draws a close button", async () => {
    invoke.mockResolvedValue("close-only");
    expect(await needsCustomChrome()).toBe(true);
  });
});

describe("closeWindow", () => {
  it("calls Window.close", async () => {
    await closeWindow();
    expect(close).toHaveBeenCalled();
  });
});
