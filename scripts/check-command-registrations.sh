#!/usr/bin/env bash
#
# `#[tauri::command]` fns have to be registered in three places, and forgetting
# one fails quietly rather than at build time (see the "add a new
# `#[tauri::command]`" notes in AGENTS.md):
#
#   1. `tauri::generate_handler![...]` in src-tauri/src/lib.rs, or the
#      webview's `invoke()` rejects with "command not found";
#   2. the `commands(&[...])` list in src-tauri/build.rs, or Tauri can't
#      generate an `allow-<command>` permission for it;
#   3. an `allow-<command>` permission in src-tauri/capabilities/default.json,
#      or the call is denied with "not allowed. Plugin not found" — in *both*
#      dev and bundled builds, because build.rs's AppManifest makes Tauri
#      enforce the ACL for local windows too.
#
# Tauri itself never cross-checks these, which is why this script exists.
#
# ast-grep supplies the command list (a `function_item` carrying the command
# attribute). The three registration lists are plain text, so they're read
# with node rather than parsed as Rust.

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
lib_rs="$root/src-tauri/src/lib.rs"
build_rs="$root/src-tauri/build.rs"
caps_json="$root/src-tauri/capabilities/default.json"

for f in "$lib_rs" "$build_rs" "$caps_json"; do
  if [ ! -f "$f" ]; then
    echo "error: expected $f to exist" >&2
    exit 2
  fi
done

if ! command -v ast-grep >/dev/null 2>&1; then
  echo "error: ast-grep is not installed (see rules/README.md)" >&2
  exit 2
fi

# The `all:` wrapper around a positive `kind` is required: ast-grep rejects a
# rule whose branches are only `follows`/`has`, and rejects `stopBy` as a list.
# shellcheck disable=SC2016  # `$NAME` is an ast-grep metavariable, not shell
commands_rule='id: tauri-commands
language: Rust
severity: hint
message: tauri command
rule:
  all:
    - kind: function_item
    - follows: { kind: attribute_item, has: { regex: "tauri::command", stopBy: end } }
    - has: { field: name, pattern: $NAME }
'

# shellcheck disable=SC2016  # single-quoted on purpose: the node body is JS
ast-grep scan --inline-rules "$commands_rule" --json=stream "$root/src-tauri/src" |
  node -e '
    const fs = require("node:fs");
    const [libPath, buildPath, capsPath] = process.argv.slice(1);

    // `--json=stream` emits one JSON object per line (unlike `--json`, which
    // pretty-prints an array). A command is a function declaration, so the
    // set only collapses multiple matches of the same fn.
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => {
      const names = new Set();
      for (const line of Buffer.concat(chunks).toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const hit = JSON.parse(line).metaVariables?.single?.NAME;
        if (hit) names.add(hit.text);
      }
      if (names.size === 0) {
        die("ast-grep found no command functions; the rule or the source", "layout changed, and this check would pass vacuously");
      }

      const lib = fs.readFileSync(libPath, "utf8");
      const build = fs.readFileSync(buildPath, "utf8");
      const caps = fs.readFileSync(capsPath, "utf8");

      // Entries look like `commands::session::write_session`; compare the last
      // path segment. `browser_host::shutdown_all` is a plain fn the handler
      // list does not contain, so filtering by the command set keeps this
      // honest in both directions.
      const handler = new Set(
        slice(lib, /generate_handler!\[([\s\S]*?)\]/, libPath)
          .split(/[\s,]+/)
          .filter(Boolean)
          .map((p) => p.split("::").pop()),
      );

      const buildList = new Set(
        [...slice(build, /commands\(&\[([\s\S]*?)\]\)/, buildPath).matchAll(/"([^"]+)"/g)].map(
          (m) => m[1],
        ),
      );

      // ACL permission names are kebab-case: `write_session` -> `allow-write-session`.
      const acl = new Set([...caps.matchAll(/"allow-([a-z0-9-]+)"/g)].map((m) => m[1]));

      const all = [...names].sort();
      const missing = [
        ["generate_handler! in src-tauri/src/lib.rs", (n) => handler.has(n)],
        [".commands(&[...]) in src-tauri/build.rs", (n) => buildList.has(n)],
        [
          "allow-<command> in src-tauri/capabilities/default.json",
          (n) => acl.has(n.replace(/_/g, "-")),
        ],
      ];

      let failed = false;
      for (const [where, has] of missing) {
        const absent = all.filter((n) => !has(n));
        if (absent.length === 0) continue;
        failed = true;
        process.stderr.write(`error: missing from ${where}:\n`);
        for (const n of absent) process.stderr.write(`  - ${n}\n`);
      }
      if (failed) {
        die(
          "A command must be registered in all three places (see AGENTS.md).",
          "A missing entry is a runtime failure, not a compile error.",
        );
      }
      console.log(`ok: ${all.length} commands registered in generate_handler!, build.rs, and the ACL`);
    });

    function slice(text, re, path) {
      const m = text.match(re);
      if (!m) die(`could not find ${re} in ${path}`);
      return m[1];
    }

    function die(...lines) {
      for (const l of lines) process.stderr.write(`error: ${l}\n`);
      process.exit(1);
    }
  ' "$lib_rs" "$build_rs" "$caps_json"
