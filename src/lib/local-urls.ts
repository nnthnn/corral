/** Local dev-server URLs ("Open :port" in the Run tab) found in run output.
 *
 * The backend doesn't know what a dev server prints, so detection is a
 * best-effort scan of the visible log text for loopback URLs — the shapes
 * Vite, Next, CRA, Astro, Rails, Django, Angular, etc. print. Nothing here
 * opens or connects to a port: the log says the server is listening at a
 * URL; the user clicks to open it. */

/** A loopback URL printed in run output. */
export interface LocalUrl {
  /** The URL to open (normalised: a wildcard bind like `0.0.0.0` becomes
   * `localhost` so a browser can reach it). */
  href: string;
  /** What the button shows, e.g. `localhost:5173`. */
  label: string;
}

/** Strip trailing sentence punctuation from a URL that ran into prose —
 * "Local: http://localhost:5173/." or "(http://localhost:3000)" — without
 * eating a meaningful path segment. `.`/`,`/`;`/`:` at the end are prose; a
 * trailing `)` only if the URL has no unmatched `(`. */
function trimUrlTail(raw: string): string {
  let out = raw;
  for (;;) {
    if (out.length === 0) return out;
    const last = out[out.length - 1];
    if (".,;:!?\"'".includes(last)) {
      out = out.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (out.match(/\(/g) ?? []).length;
      const closes = (out.match(/\)/g) ?? []).length;
      if (closes > opens) {
        out = out.slice(0, -1);
        continue;
      }
    }
    return out;
  }
}

/** Recognise a loopback host: `localhost`, `127.0.0.1`, `0.0.0.0`, `[::1]`
 * (and `[::]`). Remote hosts are ignored: "Open" should open something on
 * this machine, not an arbitrary link the log happened to mention. */
function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "0.0.0.0" ||
    h === "[::1]" ||
    h === "[::]"
  );
}

/** The URL to open for a printed one. A wildcard bind (`0.0.0.0`, `[::]`) is
 * normalised to `localhost` so the button opens in a browser; a loopback
 * spelling that names a specific address (`127.0.0.1`) is kept. */
function makeHref(u: URL): string {
  if (isWildcardHost(u.hostname)) {
    const copy = new URL(u.toString());
    copy.hostname = "localhost";
    return copy.toString();
  }
  return u.toString();
}

/** Whether `host` is a wildcard bind (not a browser-reachable address): it
 * listens on every interface, so the button should point at `localhost`
 * instead. */
function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "[::]";
}

/** The `label` shown on the button: the URL's host and port (plus a
 * non-root path), the part a dev-server banner gives the user to click.
 * Wildcard binds are labelled `localhost`, matching the href they open. */
function makeLabel(u: URL): string {
  const host = isWildcardHost(u.hostname) ? "localhost" : u.hostname;
  const port = u.port ? `:${u.port}` : "";
  const path = u.pathname && u.pathname !== "/" ? u.pathname : "";
  return `${host}${port}${path}`;
}

/** A loopback address with a required port — `localhost:5173`,
 * `127.0.0.1:8080`, `0.0.0.0:3000`, `[::1]:8080`. The port is required so
 * prose like "on localhost" (or `localhost` alone on a line) isn't taken
 * for a URL; this is the scheme-less shape many dev servers print
 * (`Local: localhost:5173`). The negative lookbehind keeps `xlocalhost:…`
 * or the host of `http://localhost:…` (already matched by `URL_RE` first)
 * out. */
const SCHEMELESS_RE =
  /(?<![\w./:-])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+(?:[/?#][^\s"'<>`]*)?/gi;

/** A loopback URL with a scheme. The lookbehind replaces the old `\b` so
 * `xhttp://localhost:3000` isn't matched mid-word. */
const URL_RE =
  /(?<!\w)(?:https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?(?:[/?#][^\s"'<>`]*)?)/gi;

/** Char classes for ESC, BEL and the ST terminator (`ESC \`), built from
 * char codes so the source carries no literal control characters (Biome's
 * noControlCharactersInRegex). */
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ST = `(?:${BEL}|${ESC}\\\\)`;

/** OSC-8 hyperlink opens in raw run output: the target URI is group 1. A
 * close has an empty URI and matches too; `findLocalUrls` ignores it. */
const OSC8_OPEN_RE = new RegExp(
  `${ESC}\\]8;[^;]*;([^${BEL}${ESC}]*)${ST}`,
  "g",
);

/** Remove ANSI/VT escape sequences from terminal text (CSI, OSC with BEL or
 * ST terminator) so wrapped URLs (`\x1b[36mhttp://localhost:5173\x1b[0m`,
 * OSC-8 hyperlinks) are found as plain text. Best-effort: it only needs to
 * see URLs, not preserve the log byte-for-byte.
 *
 * An OSC-8 hyperlink's target is dropped along with its tag; `findLocalUrls`
 * reads targets straight off the raw text with `OSC8_OPEN_RE`, so a "click
 * here" link still yields its target and one whose label echoes the URL
 * dedupes. */
export function stripAnsi(text: string): string {
  return text
    .replace(OSC8_OPEN_RE, "")
    .replace(new RegExp(`${ESC}\\][^${BEL}${ESC}]*${ST}`, "g"), "")
    .replace(new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g"), "")
    .replace(new RegExp(`${ESC}[@-Z\\\\-_]`, "g"), "");
}

/** Normalise one matched URL (with or without scheme) and return its
 * `LocalUrl`, or `null` if it isn't a loopback URL. */
function toLocalUrl(raw: string): LocalUrl | null {
  const trimmed = trimUrlTail(raw);
  if (!trimmed) return null;
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    return null;
  }
  if (!isLoopbackHost(u.hostname)) return null;
  return { href: makeHref(u), label: makeLabel(u) };
}

/** One loopback-URL match in a piece of text. */
interface LocalUrlMatch {
  raw: string;
  /** Offset (on `text`) just past the match: the ordering key, since "most
   * recently printed" is about where the printed text ends. */
  end: number;
}

/** Every loopback-URL match in `text`, latest-ending first. URL regexes run
 * on the ANSI-stripped text so a URL broken by a colour code mid-way
 * (`\x1b[1mhttp://localhost:\x1b[32m5173`) is still one URL; OSC-8 link
 * targets are read off the raw text, so a "click here" link still yields its
 * target and a label that echoes the URL dedupes against it. OSC-8 matches
 * sort at their opening tag's position (the link's printed position), but
 * their `end` is the opening tag's end, not the label's. */
function scanLocalUrlMatches(text: string): LocalUrlMatch[] {
  const found: LocalUrlMatch[] = [];
  const plain = stripAnsi(text);
  for (const re of [URL_RE, SCHEMELESS_RE]) {
    for (const m of plain.matchAll(re)) {
      const index = m.index ?? 0;
      found.push({ raw: m[0], end: index + m[0].length });
    }
  }
  const osc = [...text.matchAll(OSC8_OPEN_RE)].map((m) => {
    const target = m[1].trim();
    return { raw: target, end: m.index ?? 0 };
  });
  found.push(...osc.filter((m) => m.raw));
  // A later opening tag sorts after an earlier one; within equal `end`
  // (never for real matches) keep order stable.
  found.sort((a, b) => b.end - a.end);
  return found;
}

/** The last URL-shaped token in `text`: where it ends, and where its match
 * starts (so an unsettled token can be carried whole, however long its
 * path). A scheme'd URL with no port yet sitting right before a `:` — at the
 * end of the text it could be about to become `:port` — counts as the token
 * including that colon, so it's held rather than committed as port 80. */
function lastUrlToken(text: string): { end: number; start: number } {
  const plain = stripAnsi(text);
  let end = 0;
  let start = -1;
  for (const re of [URL_RE, SCHEMELESS_RE]) {
    for (const m of plain.matchAll(re)) {
      const e = (m.index ?? 0) + m[0].length;
      let tokenEnd = e;
      if (
        plain[e] === ":" &&
        /^https?:\/\//i.test(m[0]) &&
        !/:\d/.test(m[0].slice(7))
      ) {
        // `http://localhost:` — a port colon with no digits yet.
        tokenEnd = e + 1;
      }
      if (tokenEnd > end) {
        end = tokenEnd;
        start = m.index ?? 0;
      }
    }
  }
  for (const m of text.matchAll(OSC8_OPEN_RE)) {
    const e = (m.index ?? 0) + m[0].length;
    if (e > end) {
      end = e;
      start = m.index ?? 0;
    }
  }
  return { end, start };
}

/** Every distinct local URL in `text`, most recently printed first — the
 * dev server's banner is printed late, and a restarted server prints a new
 * port at the bottom, so the last match is the live one. Duplicates
 * (`http://localhost:5173/` twice) collapse to their latest spelling.
 *
 * Both `http://localhost:5173` and scheme-less `localhost:5173` are
 * recognised (the latter gets an `http://` href). */
export function findLocalUrls(text: string): LocalUrl[] {
  const out: LocalUrl[] = [];
  const seen = new Set<string>();
  for (const { raw } of scanLocalUrlMatches(text)) {
    const url = toLocalUrl(raw);
    if (!url || seen.has(url.href)) continue;
    seen.add(url.href);
    out.push(url);
  }
  return out;
}

/** The local URL to offer, given the retained run log: `null` when there is
 * none. */
export function localUrlFromLog(text: string): LocalUrl | null {
  return findLocalUrls(text)[0] ?? null;
}

/** How much of the previous chunk's tail an incremental scan carries so a
 * URL split across two output chunks (`http://local` + `host:5173/`), a
 * lookbehind split (`x` + `http://…`), or an OSC-8 opening tag split
 * mid-sequence still matches in a later chunk. */
const SCAN_CARRY = 512;

/** Cap on how much of an unsettled URL token is carried: a real dev-server
 * URL is far shorter; past this, the token's start is given up rather than
 * letting a bogus endless match grow the carry without bound. */
const SCAN_MAX_TOKEN = 64 * 1024;

/** Incremental version of `localUrlFromLog` for a growing log: each call is
 * handed only the *new* text and returns the local URL the chunk resolves
 * to, or `null` when it adds none (the caller keeps what it had). Only the
 * new chunk plus a short carried tail is scanned — never the whole log — so
 * a chatty dev server doesn't pay `stripAnsi` + regex over 1 MB on every
 * output event.
 *
 * A URL-shaped token reaching the chunk's end is held back until a non-URL
 * character follows it in a later chunk — that covers a URL extended by the
 * next chunk (`localhost:51` + `73`, `http://localhost:3000` + `/app`) and
 * one whose read ended exactly at the URL (the next chunk starts `\n`). The
 * carry also keeps a possible partial OSC-8 opening tag from the previous
 * chunk, so a tag split across a read boundary is whole when its next piece
 * arrives.
 *
 * "New" is decided by absolute offsets: a URL is returned only when its
 * match ends at the newest settled token *and* past everything already
 * reported (`handled`) — so a repeat from the carry is never echoed, and a
 * URL completed across a chunk boundary is reported on the chunk that
 * completes it. */
export function incrementalLocalUrlScan(): (chunk: string) => LocalUrl | null {
  let carry = "";
  // Absolute offset of `carry[0]` in the whole stream and the absolute end
  // of the text scanned so far (the "handled" point).
  let carryStart = 0;
  let handled = 0;
  return (chunk: string): LocalUrl | null => {
    if (chunk.length === 0) return null;
    const text = carry + chunk;
    // The last URL-shaped token's end and start: an unsettled token (one
    // touching the chunk's end, including a host's lone trailing `:`) is
    // carried **whole** — a URL longer than the carry window mustn't lose its
    // host when split across chunks, and `http://localhost:` mustn't commit
    // as port 80 before its digits arrive.
    const { end: tokenEnd, start: tokenStart } = lastUrlToken(text);
    if (tokenEnd === 0 || tokenEnd >= text.length) {
      // Unsettled: no URL token yet, or the last one touches the chunk's end
      // (it could still grow — a port, a path). Hold the whole unsettled
      // token (from its match start) plus any partial OSC-8 opening. A token
      // longer than any sensible cap is dropped to the window, so a bogus
      // endless token can't make the carry grow without bound.
      const keepFrom = Math.min(
        tokenStart >= 0
          ? Math.max(tokenStart, text.length - SCAN_MAX_TOKEN)
          : Math.max(0, text.length - SCAN_CARRY),
        openOscTailStart(text),
      );
      carryStart += keepFrom;
      carry = text.slice(keepFrom);
      return null;
    }
    // Trim trailing whitespace off the settled boundary so "localhost:5173 "
    // reads the same as "localhost:5173".
    let settledEnd = tokenEnd;
    while (settledEnd > 0 && /\s/.test(text[settledEnd - 1])) settledEnd--;
    // A URL is new when its match ends at the settled boundary — the last
    // token in the settled text is the newest URL text — and its match end
    // lies past `handled`.
    const found =
      settledEnd > 0 ? findLocalUrls(text.slice(0, settledEnd)) : [];
    let latest: LocalUrl | null = null;
    if (found.length > 0) {
      const u = found[0];
      // `end` of the newest match: the settled boundary itself (the settled
      // text stops at the token's end, so the match runs right to it).
      const matchEnd = carryStart + settledEnd;
      if (matchEnd > handled) latest = u;
    }
    // Commit through the settled token; keep the carry window plus a partial
    // OSC-8 opening.
    const keepFrom = Math.min(
      Math.max(0, settledEnd - SCAN_CARRY),
      openOscTailStart(text),
    );
    carryStart += keepFrom;
    handled = Math.max(handled, carryStart + (settledEnd - keepFrom));
    carry = text.slice(keepFrom);
    return latest;
  };
}

/** Where the tail that could still be an *unfinished* OSC-8 opening tag
 * starts, or `text.length` if there isn't one (nothing to hold back). An ESC
 * that starts `ESC ] 8 ;` but hasn't reached its BEL/ST terminator yet is an
 * OSC-8 sequence the next chunk can complete; holding from that ESC keeps the
 * tag in one piece for the next scan. */
function openOscTailStart(text: string): number {
  const ESC = String.fromCharCode(0x1b);
  const BEL = String.fromCharCode(0x07);
  const escAt = text.lastIndexOf(ESC);
  if (escAt === -1) return text.length;
  const tail = text.slice(escAt);
  // A terminated OSC is whole; leave it to the regexes.
  if (tail.includes(BEL) || tail.includes(ESC + "\\")) return text.length;
  // Only hold an ESC that could still become an OSC-8 open tag.
  const after = tail.slice(1);
  if (
    after.length === 0 ||
    "]8;".startsWith(after) ||
    after.startsWith("]8;")
  ) {
    return escAt;
  }
  return text.length;
}
