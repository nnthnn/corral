#!/usr/bin/env bash
# Stage the `corral` CLI as a Tauri external binary (sidecar) for the target
# being bundled. Run from `build.beforeBuildCommand`, i.e. *before* the app
# compiles: `tauri-build` resolves `bundle.externalBin` while compiling the app
# and fails when the file is missing, so staging from `beforeBundleCommand`
# (which runs after the compile) left a fresh checkout unable to bundle at all.
#
# Tauri expects `src-tauri/binaries/corral-<target-triple>` and copies it to:
#   - macOS: `Corral.app/Contents/MacOS/corral` (and signs it with the app)
#   - Linux: `/usr/bin/corral` in the .deb / .rpm / .AppImage
#
# The app finds it as a sibling of its own executable (`corral-core::bin`), and
# `start_session` prepends its directory to the agent PTY's PATH.
#
# `bundle.externalBin` lives in `src-tauri/bundle.conf.json`, not the base
# `tauri.conf.json`, so every ordinary compile (`cargo check`, `cargo test`,
# `just run`, `pnpm tauri dev`) uses a config that asks for no sidecar. This
# script only runs in the bundling builds, which merge that file in with
# `--config` — plus `pnpm tauri dev`, which shares `beforeBuildCommand` with
# `tauri build`. Forcing a release-profile `corral` there would overwrite the
# debug one `just build` leaves beside `corral-app` (where a dev binary looks
# for its CLI), so the guard below skips it. A plain `cargo build` doesn't run
# hooks at all, so there is nothing to skip.
#
# `TAURI_ENV_TARGET_TRIPLE` is set by the Tauri CLI for this hook. For a
# universal macOS build the bundler wants a fat binary named
# `corral-universal-apple-darwin`, which cargo cannot produce directly, so we
# build both slices and lipo them — and stage each slice under its own triple
# too, because each half of the app is compiled with that arch's `TARGET`,
# which is the name `tauri-build` appends to `binaries/corral` when it looks
# one up.

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

# The Tauri CLI sets `TAURI_ENV_DEBUG=true` for `tauri dev` and for
# `tauri build --debug`, and never for a release build. This script is only
# reached from `beforeBuildCommand`, which `tauri dev` shares with `tauri build`
# — so without this guard a dev run would stage a release-profile CLI over the
# debug one `just build` leaves beside `corral-app`.
#
# The variable is not enough on its own in the other direction: a debug `tauri
# build` is a real bundle and does need the sidecar, while `tauri dev` must skip
# it. The discriminator is `TAURI_CONFIG`: the CLI serializes the merged
# `--config` patch into it, and only a bundling command passes one (no config
# of ours asks for a sidecar otherwise). `just bundle-check` relies on this to
# exercise staging through the debug profile.
#
# Parsed as JSON, not grepped: the value is a JSON document, and a `grep` for
# `externalBin` would also fire on an unrelated string (a path, a description)
# or on an empty `"externalBin": []` that asks for nothing. `check-bundle-cli.sh`
# parses the same document the same way; keep the two answering the same
# question (does this build ship a sidecar?) rather than one accepting a string
# the other rejects.
wants_external_bin() {
  node --input-type=module -e '
    // stdin is TAURI_CONFIG, or empty when no --config was passed.
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    if (raw.trim()) {
      try {
        const bin = JSON.parse(raw)?.bundle?.externalBin;
        process.exit(Array.isArray(bin) && bin.length > 0 ? 0 : 1);
      } catch {
        process.exit(1);
      }
    }
    process.exit(1);
  ' <<<"${TAURI_CONFIG:-}"
}

if [[ "${TAURI_ENV_DEBUG:-}" == "true" ]]; then
  if ! wants_external_bin; then
    echo "dev build: skipping the CLI sidecar staging (use 'just build' for a debuggable corral)"
    exit 0
  fi
fi

triple="${TAURI_ENV_TARGET_TRIPLE:-}"
if [[ -z "$triple" ]]; then
  triple="$(rustc -vV | sed -n 's/^host: //p')"
fi
# The triple is spliced into a path under `src-tauri/binaries/`, and that path is
# executed at the end of this script. Anything that isn't a plausible triple
# (`../x`, an empty rustc probe, a shell-metacharacter typo) must not get that
# far — this is the one input here that doesn't come from a hard-coded argument.
if [[ ! "$triple" =~ ^[A-Za-z0-9_.-]+$ ]]; then
  echo "error: refusing to use target triple '$triple' (from TAURI_ENV_TARGET_TRIPLE)" >&2
  exit 1
fi

# `--locked` keeps a *release* reproducible from the committed `Cargo.lock`
# (mirroring the workflow's `--frozen-lockfile` for pnpm). Only applied when
# GitHub Actions runs it (`CI` is set there), so a local `just bundle` still
# works while a lockfile is being changed — CI is exactly where an out-of-date
# lockfile should fail loudly instead.
#
# macOS's bash 3.2 aborts on `"${empty_array[@]}"` under `set -u` (`locked[@]:
# unbound variable`) where bash 4.4+ expands it to nothing, so this script has
# to keep running on both. Hence no array for the optional flag, and a `cargo`
# wrapper instead of passing one long array (see `run_cargo` below).
locked=""
if [[ -n "${CI:-}" ]]; then
  locked="--locked"
fi

# `profile_dir` is where cargo puts the binary; `build_profile` is the flag that
# selects it. `--profile dev` (`tauri build --debug`) is two words, so it is
# word-split deliberately at the call sites — cargo has no `--debug`, and passing
# it quoted as one argument fails with `Usage: cargo build`. `just bundle` /
# `just universal` pass no `--debug` (release profile); `just bundle-check` — the
# CI step — is a debug `tauri build`, which is what keeps this branch exercised.
#
# Every build below passes `--target "$triple"` (needed for the universal
# slices), so the binary always lands under `<target>/<triple>/<profile>/` —
# *not* `<target>/<profile>/`. Getting this wrong is invisible for a release
# host build, where the triple dir exists anyway, and fails only for
# `tauri build --debug` (i.e. `just bundle-check`). Verified: `just bundle-check`
# builds + packages + verifies a debug `.app` with the sidecar inside.
profile_dir="release"
build_profile="--release"
if [[ "${TAURI_ENV_DEBUG:-}" == "true" ]]; then
  profile_dir="debug"
  build_profile="--profile dev"
fi

run_cargo() {
  # shellcheck disable=SC2086 # word-splitting `--profile dev` is intended
  if [[ -n "$locked" ]]; then
    cargo build -p corral-cli $build_profile "$locked" "$@"
  else
    cargo build -p corral-cli $build_profile "$@"
  fi
}

target_dir="${CARGO_TARGET_DIR:-target}"
mkdir -p src-tauri/binaries
destination="src-tauri/binaries/corral-$triple"

# Copy one built CLI to `src-tauri/binaries/<dest-name>`, with the same
# missing-artifact diagnostics for the host and the per-arch universal slices.
#
# The `cmp` guard is not an optimisation: `tauri-build` emits
# `cargo:rerun-if-changed` for the staged file, so re-staging byte-identical
# content on the next `tauri build` would bump its mtime and recompile
# `corral-app` for nothing.
stage() {
  local built="$1" dest="$2"
  if [[ ! -x "$built" ]]; then
    echo "error: cargo succeeded but $built is missing (expected under target dir $target_dir)" >&2
    exit 1
  fi
  if cmp -s "$built" "$dest"; then
    return 0
  fi
  # Copy beside the destination, chmod, then move in: an interrupted `cp`
  # straight into `src-tauri/binaries/` would leave a truncated file that
  # `tauri-build` watches and that the next guard tries to run.
  cp "$built" "$dest.tmp"
  chmod +x "$dest.tmp"
  mv -f "$dest.tmp" "$dest"
}

# Where cargo puts `<triple>`'s CLI. Always includes the triple because every
# build passes `--target` (see `profile_dir` above); this is the path that
# `tauri-build` and the bundler resolve for a given arch.
built_for() {
  printf '%s/%s/%s/corral' "$target_dir" "$1" "$profile_dir"
}

if [[ "$triple" == universal-apple-darwin ]]; then
  if ! command -v lipo >/dev/null 2>&1; then
    echo "error: lipo is required for universal-apple-darwin (macOS only)" >&2
    exit 1
  fi
  # A real array is safe here, including on macOS's bash 3.2: the `set -u` trap
  # there is *empty* array expansion (`"${arr[@]}"` with no elements), and both
  # slices are always pushed before the expansion below. That is not true of
  # `locked` above, which is why that one stays a plain string.
  slices=()
  for arch in aarch64-apple-darwin x86_64-apple-darwin; do
    run_cargo --target "$arch"
    slice="$(built_for "$arch")"
    slices+=("$slice")
    # Every slice also needs its own name: `tauri-build` validates
    # `binaries/corral-<cargo TARGET>` while compiling that half of the app, and
    # the fat copy below is only what the bundler reads.
    stage "$slice" "src-tauri/binaries/corral-$arch"
  done
  # Write the fat binary beside the destination and move it in only when the
  # bytes changed: `lipo` rewrites its output every run, which would bump the
  # mtime `tauri-build` watches and recompile `corral-app` for nothing.
  fat_tmp="$destination.lipo.tmp"
  lipo -create "${slices[@]}" -output "$fat_tmp"
  chmod +x "$fat_tmp"
  if cmp -s "$fat_tmp" "$destination"; then
    rm -f "$fat_tmp"
  else
    mv -f "$fat_tmp" "$destination"
  fi
else
  run_cargo --target "$triple"
  stage "$(built_for "$triple")" "$destination"
fi

# The executable bit is what makes the bundled copy runnable at all, so set it
# explicitly for the non-universal path too (`stage` already does, and the fat
# path above chmods its temp file). `chmod` bumps ctime only, never mtime, so
# the `cmp` guards keep working on the next run.
chmod +x "$destination"

# A successful build should always produce a runnable CLI, but a stale path or a
# partially configured target dir could leave an old copy in place — and a broken
# `corral` in the bundle builds fine and only fails later, at every Claude Code
# status hook (or at every `corral` invocation from an AppImage). Refuse to
# stage something that doesn't even report its version.
if ! "$destination" --version >/dev/null 2>&1; then
  echo "error: $destination does not run (a sidecar with the wrong arch?):" >&2
  file "$destination" >&2 || true
  exit 1
fi

echo "staged sidecar: $destination ($("$destination" --version))"
