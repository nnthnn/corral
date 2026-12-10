import { beforeEach, describe, expect, it, vi } from "vitest";

const { isDecorated, close } = vi.hoisted(() => ({
  isDecorated: vi.fn(),
  close: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({ isDecorated, close })),
}));

import {
  closeWindow,
  needsCustomChrome,
  windowChromeKind,
} from "./window-chrome";

/** jsdom has no `matchMedia`; stub just enough of it for the Darwin check. */
function stubMatchMedia(matches: boolean): void {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches }) as unknown as MediaQueryList),
  );
}

beforeEach(() => {
  isDecorated.mockReset();
  close.mockReset().mockResolvedValue(undefined);
  vi.unstubAllGlobals();
});

describe("windowChromeKind", () => {
  it("is 'none' when the OS drew real decorations", async () => {
    isDecorated.mockResolvedValue(true);
    stubMatchMedia(false);
    expect(await windowChromeKind()).toBe("none");
  });

  it("is 'macos' for an undecorated Darwin webview (overlay title bar)", async () => {
    isDecorated.mockResolvedValue(false);
    stubMatchMedia(true);
    expect(await windowChromeKind()).toBe("macos");
  });

  it("is 'close-only' for an undecorated window without traffic lights", async () => {
    isDecorated.mockResolvedValue(false);
    stubMatchMedia(false);
    expect(await windowChromeKind()).toBe("close-only");
  });

  it("is 'close-only' when the check itself throws", async () => {
    isDecorated.mockRejectedValue(new Error("no window"));
    expect(await windowChromeKind()).toBe("close-only");
  });
});

describe("needsCustomChrome", () => {
  it("is false for macOS's overlay title bar — the traffic lights close it", async () => {
    isDecorated.mockResolvedValue(false);
    stubMatchMedia(true);
    expect(await needsCustomChrome()).toBe(false);
  });

  it("is true when nothing draws a close button", async () => {
    isDecorated.mockResolvedValue(false);
    stubMatchMedia(false);
    expect(await needsCustomChrome()).toBe(true);
  });
});

describe("closeWindow", () => {
  it("calls Window.close", async () => {
    await closeWindow();
    expect(close).toHaveBeenCalled();
  });
});
