#!/usr/bin/env bash
# Refuse to package an app that isn't set up to ship the `corral` CLI.
#
# Run as `build.beforeBundleCommand`, which fires exactly when packages are
# about to be produced (`tauri build` after compiling, and every `tauri bundle`,
# which packages an app compiled earlier) and not for `tauri dev`.
#
# Why a guard exists at all: `externalBin` lives in `src-tauri/bundle.conf.json`
# (merged in with `--config` by the bundling commands, so every other compile
# works in a fresh checkout with nothing staged). A `pnpm tauri build` without
# that flag still compiles, packages, installs and launches — it just has no
# `corral` inside, which only surfaces for users: every Claude Code status hook,
# and every `corral` call from an AppImage, exits 127. The compile can't catch
# that (with no `externalBin` there is nothing to validate), so this checks the
# two things the bundler needs just before it acts:
#
#   1. the effective config asks for the sidecar, and
#   2. the file `tauri-build` validated at compile time is still on disk and
#      runnable. Without `externalBin` the compile never looked at it, so it can
#      be missing (nothing staged) or a corrupt/mtime-only leftover.
#
# `scripts/verify-bundled-cli.sh` then inspects the finished artifacts; this one
# fails fast, before the (slow) bundler runs.
#
# Which config is "the effective one": Tauri exports the merged config (base
# file plus every `--config`) to the hook as `TAURI_CONFIG`, so that is the
# source of truth here. `beforeBundleCommand` receives no arguments of its own
# (the hook runner execs the command through a shell), so there is nothing to
# read from `$@`.
#
# Parsing goes through `node`, not `jq`: node is already a hard prerequisite of
# the repo (`beforeBuildCommand` runs `pnpm build`), whereas `jq` isn't installed
# on every machine — and a missing tool would make the guard fail every build
# while blaming the config.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

src_dir=src-tauri

# One `node` run answers both questions and fails loudly (exit 2) on anything it
# can't read, so bash doesn't have to re-implement JSON handling. Prints the
# staged triples as one space-separated line on success.
result="$(
  node --input-type=module -e '
    import fs from "node:fs";

    const [srcDir, inline] = process.argv.slice(1);
    const fail = (msg) => {
      process.stderr.write(`error: ${msg}\n`);
      process.exit(2);
    };

    let configPath = `${srcDir}/tauri.conf.json`;
    let config;
    let source;
    if (inline) {
      source = "TAURI_CONFIG (the merged config the bundler is about to use)";
      try {
        config = JSON.parse(inline);
      } catch {
        fail(`could not parse ${source} as JSON`);
      }
    } else {
      // Reachable from a real `tauri build` / `tauri bundle` that forgot
      // `--config`: Tauri only exports TAURI_CONFIG when a config *was* merged.
      source = "the Tauri config";
      try {
        config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      } catch (err) {
        fail(`could not read ${configPath}: ${err.message}`);
      }
    }

    const bin = config?.bundle?.externalBin;
    if (bin === undefined || bin === null) {
      fail(
        `bundle.externalBin is unset in ${source}. Building this way would ship ` +
          `a package with no corral CLI (status hooks would exit 127).\n` +
          `       Pass \x27--config src-tauri/bundle.conf.json\x27, or use \x27just bundle\x27 / ` +
          `\x27just universal\x27 / \x27just bundle-check\x27,\n` +
          `       which do.`
      );
    }
    if (!Array.isArray(bin) || bin.length === 0) {
      fail(`bundle.externalBin in ${source} is not a non-empty list — nothing would be packaged.`);
    }

    // Same resolution `tauri-build` used while compiling: the target triple
    // comes from `TAURI_ENV_TARGET_TRIPLE` (Tauri sets it for the hook; a
    // hand-run falls back to the host).
    const { execFileSync } = await import("node:child_process");
    const triple =
      process.env.TAURI_ENV_TARGET_TRIPLE ||
      execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)?.[1];
    if (!triple) fail("could not determine the target triple (TAURI_ENV_TARGET_TRIPLE unset and \x60rustc -vV\x60 gave no host)");

    // For a universal build every anchor is `binaries/<name>-universal-apple-darwin`
    // in the bundler, but each half of the app was compiled against its own
    // slice triple — and `stage-cli-sidecar.sh` stages all of them.
    const triples =
      triple === "universal-apple-darwin" ? ["aarch64-apple-darwin", "x86_64-apple-darwin", triple] : [triple];

    for (const entry of bin) {
      const anchor = entry.includes(".") ? entry.slice(0, entry.lastIndexOf(".")) : entry;
      const base = `${srcDir}/${anchor}`;
      for (const t of triples) {
        const path = `${base}-${t}`;
        const deny = `${base}-${t}.exe`;
        const real = fs.existsSync(path) ? path : fs.existsSync(deny) ? deny : null;
        if (!real) fail(`${real ?? path} is missing, but ${source} lists it as a sidecar. Was scripts/stage-cli-sidecar.sh skipped?`);
        try {
          fs.accessSync(real, fs.constants.X_OK);
        } catch {
          fail(`${real} is not executable`);
        }
      }
    }

    process.stdout.write(triples.join(" "));
  ' "$src_dir" "${TAURI_CONFIG:-}"
)" || exit 1

# Running the binary here (rather than only checking the bit) catches the case
# this guard exists for: a staged file that is the wrong arch or not a real CLI,
# which no compile ever validated if `externalBin` was missing back then.
for triple in $result; do
  staged="$src_dir/binaries/corral-$triple"
  actual="$(rustc -vV | sed -n 's/^host: //p')"
  # A cross-compiled sidecar can't be run on this host; the release workflow
  # verifies those from the packaged artifacts instead.
  if [[ "$triple" != "$actual" ]]; then
    echo "bundle guard: $staged is a sidecar for $triple (not this host, skipping the run check)"
    continue
  fi
  if ! "$staged" --version >/dev/null 2>&1; then
    echo "error: $staged does not run:" >&2
    file "$staged" >&2 || true
    exit 1
  fi
  echo "bundle guard: $("$staged" --version)"
done
