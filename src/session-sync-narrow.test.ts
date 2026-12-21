import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { narrowSyncOutputRefresh } from "./session";

/** A real xterm in jsdom (the DOM renderer — WebGL isn't available in jsdom),
 * used to prove the synchronized-output narrowing: a DEC-2026-wrapped frame
 * that prints one glyph must render only the dirty rows, not the whole
 * viewport. The xterm internals `narrowSyncOutputRefresh` wraps are the same
 * in every renderer (RenderService / InputHandler are renderer-agnostic). */
async function openTerm(cols: number, rows: number) {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientWidth", { value: 800 });
  Object.defineProperty(el, "clientHeight", { value: 400 });
  document.body.appendChild(el);
  if (!window.matchMedia) {
    // xterm's CoreBrowserService asks for a DPR media query at open().
    window.matchMedia = () =>
      ({
        matches: false,
        media: "",
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList;
  }
  const term = new Terminal({ cols, rows });
  term.open(el);
  // Let open()'s initial full refresh render before we start recording.
  await new Promise((r) => setTimeout(r, 50));
  return { term, el };
}

/** Record the row ranges the renderer is told to paint, one entry per render. */
function recordRenderRows(term: Terminal): string[] {
  // xterm internals: reach the active renderer through the private core, the
  // same way `narrowSyncOutputRefresh` does.
  const renderer = (
    term as unknown as {
      _core: {
        _renderService: {
          _renderer: {
            value: { renderRows: (a: number, b: number) => void };
          };
        };
      };
    }
  )._core._renderService._renderer.value;
  const calls: string[] = [];
  const orig = renderer.renderRows.bind(renderer);
  renderer.renderRows = (a: number, b: number) => {
    calls.push(`${a}-${b}`);
    return orig(a, b);
  };
  return calls;
}

// 1-based row 30 of 57, the glyph on the same row — mirrors opencode's frame
// (`\x1b[?2026h\x1b[?25l\x1b[30;6Hf…\x1b[30;7H\x1b[?25h\x1b[?2026l`).
const frame = (payload: string) =>
  `\x1b[?2026h\x1b[?25l${payload}\x1b[?25h\x1b[?2026l`;

describe("narrowSyncOutputRefresh", () => {
  it("without the narrow, a DEC-2026 frame repaints the whole viewport", async () => {
    const { term } = await openTerm(40, 57);
    const calls = recordRenderRows(term);
    term.write(frame("\x1b[30;6Hf\x1b[30;7H"));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toEqual(["0-56"]);
    term.dispose();
  });

  it("narrows a DEC-2026 frame to its dirty rows (not the whole screen)", async () => {
    const { term } = await openTerm(40, 57);
    narrowSyncOutputRefresh(term);
    // Park the cursor on the prompt row first (opencode's frame addresses
    // the input line with CSI, which is where its keystroke echo lands).
    term.write("\x1b[30;1H");
    await new Promise((r) => setTimeout(r, 50));
    const calls = recordRenderRows(term);
    term.write(frame("\x1b[30;6Hf\x1b[30;7H"));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.length).toBe(1);
    const [start, end] = (calls[0] ?? "").split("-").map(Number);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeLessThan(56);
    expect(start).toBeLessThanOrEqual(29);
    expect(end).toBeGreaterThanOrEqual(29);
    term.dispose();
  });

  it("leaves a full refresh with no sync-mode frame in front of it alone", async () => {
    const { term } = await openTerm(40, 57);
    narrowSyncOutputRefresh(term);
    const calls = recordRenderRows(term);
    // Resize forces a real full-viewport repaint.
    term.resize(60, 57);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toContain("0-56");
    term.dispose();
  });

  it("repaints the old cursor row even when the frame leaves it undirtied", async () => {
    const { term } = await openTerm(40, 57);
    narrowSyncOutputRefresh(term);
    // Cursor parked on row 10 (drawn there by the plain write).
    term.write("\x1b[10;1H");
    await new Promise((r) => setTimeout(r, 50));
    const calls = recordRenderRows(term);
    // A sync frame that moves the cursor to row 30, prints nothing, and
    // closes: only the cursor row's redraw refresh is requested.
    term.write(frame("\x1b[30;1H"));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.length).toBe(1);
    const [start, end] = (calls[0] ?? "").split("-").map(Number);
    // Both the old cursor row (9) and the new one (29) are repainted; the
    // range still does not span the whole viewport.
    expect(start).toBeLessThanOrEqual(9);
    expect(end).toBeGreaterThanOrEqual(29);
    expect(end).toBeLessThan(56);
    term.dispose();
  });

  it("stays a single-row render when the cursor does not move", async () => {
    const { term } = await openTerm(40, 57);
    narrowSyncOutputRefresh(term);
    term.write("\x1b[30;1H");
    await new Promise((r) => setTimeout(r, 50));
    const calls = recordRenderRows(term);
    term.write(frame("\x1b[30;6Hf\x1b[30;7H"));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.length).toBe(1);
    const [start, end] = (calls[0] ?? "").split("-").map(Number);
    expect(start).toBe(29);
    expect(end).toBe(29);
    term.dispose();
  });

  it("keeps normal (non-sync) writes rendering their dirty rows only", async () => {
    const { term } = await openTerm(40, 57);
    narrowSyncOutputRefresh(term);
    const calls = recordRenderRows(term);
    term.write("\x1b[10;3Hhello");
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatch(/^\d+-\d+$/);
    expect(calls[0]).not.toBe("0-56");
    term.dispose();
  });
});
