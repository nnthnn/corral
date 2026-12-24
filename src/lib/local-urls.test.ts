import { describe, expect, it } from "vitest";
import {
  findLocalUrls,
  incrementalLocalUrlScan,
  localUrlFromLog,
  stripAnsi,
} from "./local-urls";

describe("stripAnsi", () => {
  it("removes SGR colour codes wrapping a URL", () => {
    expect(stripAnsi("\x1b[36mhttp://localhost:5173\x1b[0m")).toBe(
      "http://localhost:5173",
    );
  });

  it("removes OSC-8 hyperlink tags, keeping their visible text", () => {
    expect(
      stripAnsi(
        "\x1b]8;;http://localhost:3000\x1b\\http://localhost:3000\x1b]8;;\x1b\\",
      ),
    ).toBe("http://localhost:3000");
    expect(
      stripAnsi("\x1b]8;;http://localhost:3000\x1b\\click here\x1b]8;;\x1b\\"),
    ).toBe("click here");
  });
});

describe("findLocalUrls", () => {
  it("finds a Vite-style banner URL", () => {
    expect(findLocalUrls("  ➜  Local:   http://localhost:5173/\n")).toEqual([
      { href: "http://localhost:5173/", label: "localhost:5173" },
    ]);
  });

  it("finds the scheme-less localhost:port banners too", () => {
    expect(findLocalUrls("  Local:   localhost:5173\n")).toEqual([
      { href: "http://localhost:5173/", label: "localhost:5173" },
    ]);
    expect(findLocalUrls("listening at 0.0.0.0:3000")).toEqual([
      { href: "http://localhost:3000/", label: "localhost:3000" },
    ]);
    expect(findLocalUrls("http://[::1]:8080/app")).toEqual([
      { href: "http://[::1]:8080/app", label: "[::1]:8080/app" },
    ]);
  });

  it("normalises a wildcard bind (0.0.0.0 / [::]) to localhost", () => {
    expect(findLocalUrls("listening on http://0.0.0.0:3000")).toEqual([
      { href: "http://localhost:3000/", label: "localhost:3000" },
    ]);
    expect(findLocalUrls("listening on http://[::]:8080/app")).toEqual([
      { href: "http://localhost:8080/app", label: "localhost:8080/app" },
    ]);
  });

  it("keeps a specific loopback address as printed", () => {
    expect(findLocalUrls("Server at http://127.0.0.1:8080")).toEqual([
      { href: "http://127.0.0.1:8080/", label: "127.0.0.1:8080" },
    ]);
  });

  it("ignores remote hosts, even in the same line as a local one", () => {
    expect(
      findLocalUrls("Docs: https://vite.dev  Local: http://localhost:5173"),
    ).toEqual([{ href: "http://localhost:5173/", label: "localhost:5173" }]);
    expect(findLocalUrls("see https://example.com/docs")).toEqual([]);
  });

  it("does not match a loopback address mid-word or without a scheme", () => {
    expect(findLocalUrls("xhttp://localhost:3000")).toEqual([]);
    expect(findLocalUrls("newlocalhost:5173")).toEqual([]);
    expect(findLocalUrls("http://localhost")).toEqual([
      { href: "http://localhost/", label: "localhost" },
    ]);
  });

  it("strips trailing sentence punctuation that ran into prose", () => {
    expect(localUrlFromLog("Open http://localhost:3000.")).toEqual({
      href: "http://localhost:3000/",
      label: "localhost:3000",
    });
    expect(localUrlFromLog("(http://localhost:3000)")).toEqual({
      href: "http://localhost:3000/",
      label: "localhost:3000",
    });
    expect(localUrlFromLog("http://localhost:3000/wiki/Foo_(bar)")).toEqual({
      href: "http://localhost:3000/wiki/Foo_(bar)",
      label: "localhost:3000/wiki/Foo_(bar)",
    });
  });

  it("orders the most recently printed URL first and drops duplicates", () => {
    const out = findLocalUrls(
      "http://localhost:3000\nhttp://localhost:5173\nhttp://localhost:3000\n",
    );
    expect(out.map((u) => u.label)).toEqual([
      "localhost:3000",
      "localhost:5173",
    ]);
  });

  it("sees a URL split across ANSI colour boundaries", () => {
    expect(
      localUrlFromLog("  Local: \x1b[1mhttp://localhost:\x1b[32m5173\x1b[0m/"),
    ).toEqual({ href: "http://localhost:5173/", label: "localhost:5173" });
  });

  it("keeps an OSC-8 hyperlink's target even when its label is just text", () => {
    expect(
      localUrlFromLog(
        "\x1b]8;;http://localhost:3000/app\x1b\\click here\x1b]8;;\x1b\\",
      ),
    ).toEqual({
      href: "http://localhost:3000/app",
      label: "localhost:3000/app",
    });
  });

  it("doesn't count an echoed OSC-8 link twice", () => {
    const out = findLocalUrls(
      "\x1b]8;;http://localhost:3000\x1b\\http://localhost:3000\x1b]8;;\x1b\\",
    );
    expect(out).toEqual([
      { href: "http://localhost:3000/", label: "localhost:3000" },
    ]);
  });

  it("ignores non-URLs that merely mention localhost", () => {
    expect(findLocalUrls("set HOST=localhost PORT=5173")).toEqual([]);
    expect(localUrlFromLog("")).toBeNull();
  });
});

describe("incrementalLocalUrlScan", () => {
  it("finds a URL appended in a later chunk", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("compiled successfully\n")).toBeNull();
    expect(scan("  Local:   localhost:5173\n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
  });

  it("sees a URL split across two chunks (carried tail)", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("Local: http://local")).toBeNull();
    expect(scan("host:5173/\n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
  });

  it("reports a URL whose chunk ends right at its end, once the next chunk arrives", () => {
    const scan = incrementalLocalUrlScan();
    // The PTY read splits right after the URL: the next chunk is just a newline.
    expect(scan("  ➜  Local:   http://localhost:5173/")).toBeNull();
    expect(scan("\n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
    // And once more with trailing text arriving in a third chunk.
    const scan2 = incrementalLocalUrlScan();
    expect(scan2("  Local: localhost:5173")).toBeNull();
    expect(scan2("\n  ready\n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
  });

  it("finds an OSC-8 link split across chunks", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("\x1b]8;;http://localhost:6000\x1b\\")).toBeNull();
    expect(scan("click here\x1b]8;;\x1b\\\n")).toEqual({
      href: "http://localhost:6000/",
      label: "localhost:6000",
    });
    // Split inside the opening tag itself.
    const scan2 = incrementalLocalUrlScan();
    expect(scan2("\x1b]8;;http://local")).toBeNull();
    expect(scan2("host:6000\x1b\\here\x1b]8;;\x1b\\ \n")).toEqual({
      href: "http://localhost:6000/",
      label: "localhost:6000",
    });
  });

  it("doesn't commit a URL that may be extended by the next chunk", () => {
    const scan = incrementalLocalUrlScan();
    // `localhost:51` could still become `localhost:5173`.
    expect(scan("Local: localhost:51")).toBeNull();
    expect(scan("73/\n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
    // A complete URL is committed once a non-URL character follows it.
    expect(scan("Local: localhost:5173 \n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
  });

  it("doesn't turn a rejected prefix into a match across a chunk split", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("x")).toBeNull();
    expect(scan("http://localhost:3000\n")).toBeNull();
    // Once more text settles the token, it's still rejected (not `localhost`).
    expect(scan("still text\n")).toBeNull();
  });

  it("commits a later URL in the same carry", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("first localhost:3000\n")).toEqual({
      href: "http://localhost:3000/",
      label: "localhost:3000",
    });
    expect(scan("then localhost:5173 \n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
  });

  it("reports the most recently printed URL of a chunk with two", () => {
    // Inside one chunk the most recently printed URL wins; a later chunk
    // with no URL returns null so the caller keeps it.
    const scan = incrementalLocalUrlScan();
    expect(scan("a localhost:3000\nb localhost:5173\n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
    expect(scan("no url here\n")).toBeNull();
  });

  it("doesn't re-report an earlier URL from the carry", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("first localhost:3000 \n")).toEqual({
      href: "http://localhost:3000/",
      label: "localhost:3000",
    });
    // The carry still holds `localhost:3000` as lookbehind context; a
    // settled chunk with no *new* URL must not echo it back.
    expect(scan("no url here at all\n")).toBeNull();
  });

  it("carries a URL split across two chunks", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("Local: http://local")).toBeNull();
    expect(scan("host:5173/\n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
  });

  it("keeps the earlier URL up when a later chunk adds none", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("first: localhost:3000\n")).toEqual({
      href: "http://localhost:3000/",
      label: "localhost:3000",
    });
    // No new URL in the next chunk: it returns null, so the caller keeps the
    // earlier one rather than the old URL being echoed back as new.
    expect(scan("still serving\n")).toBeNull();
    expect(scan("nothing to see here\n")).toBeNull();
  });

  it("holds a URL longer than the carry window across a boundary", () => {
    // The chunk ends exactly at the URL; its length exceeds SCAN_CARRY, so a
    // fixed window would keep only the tail and lose the host.
    const scan = incrementalLocalUrlScan();
    const longUrl = `http://localhost:5173/${"a".repeat(500)}`;
    expect(scan(`Local: ${longUrl}`)).toBeNull();
    expect(scan("\n")).toEqual({
      href: longUrl,
      label: `localhost:5173/${"a".repeat(500)}`,
    });
  });

  it("doesn't commit a scheme URL before its port arrives", () => {
    const scan = incrementalLocalUrlScan();
    expect(scan("Local: http://localhost:")).toBeNull();
    expect(scan("5173/\n")).toEqual({
      href: "http://localhost:5173/",
      label: "localhost:5173",
    });
    // A portless scheme URL followed by prose still works (held one chunk,
    // reported when a non-colon follows).
    const scan2 = incrementalLocalUrlScan();
    expect(scan2("see http://localhost ")).toEqual({
      href: "http://localhost/",
      label: "localhost",
    });
  });

  it("finds a URL split across several chunks of a long path", () => {
    const scan = incrementalLocalUrlScan();
    const longPath = `/very/${"long/".repeat(12)}path`;
    expect(
      scan(`Local: http://localhost:8080/very/${"long/".repeat(6)}`),
    ).toBeNull();
    expect(scan(`long/${"long/".repeat(4)}`)).toBeNull();
    expect(scan(`long/path\n`)).toEqual({
      href: `http://localhost:8080${longPath}`,
      label: `localhost:8080${longPath}`,
    });
  });
});
