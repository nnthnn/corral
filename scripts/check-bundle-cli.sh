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

    // The staged file names come from the *target* triple, not the host. The
    // release workflow and `just bundle` build for the host on the host, but a
    // cross build (or the per-arch slices of `just universal`) differs, and
    // mixing the two is how the old beforeBundleCommand hook staged the host
    // file for a target that needed another arch. `TAURI_ENV_TARGET_TRIPLE` is
    // authoritative; falling back to the host only keeps a hand-run working.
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

host="$(rustc -vV | sed -n 's/^host: //p')"

# True when `$1` is a Mach-O/ELF binary that this host cannot execute: a real
# binary format, but none of its arches match the host's. Used to tell "cross
# build" apart from "broken staged file" after a run returns 126. `lipo -archs`
# is the macOS truth (it lists every slice, so a universal binary that includes
# the host is runnable); on Linux `readelf`/`file` name the one machine type.
cross_arch() {
  local f="$1" arches arch
  case "$host" in
    *-apple-*)
      command -v lipo >/dev/null 2>&1 || return 1
      arches="$(lipo -archs "$f" 2>/dev/null)" || return 1
      [[ -n "$arches" ]] || return 1
      # `lipo -archs` lists one word per slice (`arm64e`/`arm64e.x1`/`x86_64`),
      # so compare each word against the host's leading triple component.
      # `host` is the full triple (`aarch64-apple-darwin`), so take its first
      # field; matching the whole triple would never equal `aarch64`.
      for arch in $arches; do
        case "${host%%-*}:$arch" in
          aarch64:arm64* | aarch64:aarch64* | x86_64:x86_64*) return 1 ;;
        esac
      done
      return 0
      ;;
    *-linux-*)
      arch="$(file -b "$f" 2>/dev/null)"
      [[ "$arch" == ELF* || "$arch" == *"Mach-O"* ]] || return 1
      case "$host" in
        x86_64-*) [[ "$arch" == *"x86-64"* ]] && return 1 ;;
        aarch64-*) [[ "$arch" == *"ARM aarch64"* ]] && return 1 ;;
      esac
      return 0
      ;;
  esac
  return 1
}

# Running the binary here (rather than only checking the bit) catches the case
# this guard exists for: a staged file that is the wrong arch or not a real CLI,
# which no compile ever validated if `externalBin` was missing back then.
#
# Whether it *can* run is decided by trying it, not by comparing `$triple` to
# the host: a cross build (`CARGO_BUILD_TARGET`, `--target …`) stages a file for
# another arch that can't be exec'd here, while the host name still differs
# from the target name. Skipping on a name mismatch silently disabled this check
# in exactly the build where the wrong-arch case is reachable; the bundler still
# needs the file, so only a genuine "can't execute that format" is a skip.
for triple in $result; do
  staged="$src_dir/binaries/corral-$triple"
  # Capture the exit status in the same statement as the run: a bare `$?` after
  # an `if`/`[[ … ]]` reports that test, not the command, which would turn a
  # successful run into a "does not run" failure.
  run_status=0
  out="$("$staged" --version 2>&1)" || run_status=$?
  if [[ $run_status -eq 0 ]]; then
    echo "bundle guard: $out"
    continue
  fi
  # A cross-compiled sidecar can't be exec'd here. `bash` reports that as 126
  # ("cannot execute binary file") on macOS and Linux alike, but so does a
  # truncated/wrong-format *Mach-O* — so 126 alone isn't proof. Decide by arch:
  # if the file carries a real binary format and the host cannot run any of
  # its architectures, it's a cross build; the packaged artifact check (in
  # verify-bundled-cli.sh) then does the run check on the target's own terms.
  # Anything else (a script exiting non-zero, a text file staged by mistake) is
  # a real failure.
  if [[ $run_status -eq 126 ]] && cross_arch "$staged"; then
    echo "bundle guard: $staged is a $triple sidecar (not runnable on $host; the packaged artifact check covers it)"
    continue
  fi
  echo "error: $staged does not run on $host (exit $run_status):" >&2
  file -b "$staged" >&2 || true
  printf '%s\n' "$out" | head -3 >&2
  exit 1
done
