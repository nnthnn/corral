#!/usr/bin/env bash
# Verify that a finished bundle actually contains a working `corral` CLI.
#
# The CLI reaches the packages only through `bundle.externalBin`. A build that
# exits 0 says nothing about what landed in the artifact, so this extracts the
# packaged copy and runs it. Used by `just bundle` / `just bundle-check` /
# `just verify-bundle` and by the release workflow, so local and CI verification
# are one implementation rather than two that can drift.
#
# Usage: verify-bundled-cli.sh <bundle-dir> [--require-all]
#   e.g. verify-bundled-cli.sh target/release/bundle
#        verify-bundled-cli.sh target/universal-apple-darwin/release/bundle
#
# Every package format found is inspected. `--require-all` (used by the release
# workflow, which publishes all three Linux formats) additionally fails when a
# format is missing or when its tooling isn't installed, instead of skipping it.

set -euo pipefail

require_all=0
if [[ $# -eq 2 && "$2" == "--require-all" ]]; then
  require_all=1
elif [[ $# -ne 1 ]]; then
  echo "usage: $(basename "$0") <bundle-dir> [--require-all]" >&2
  exit 2
fi
if [[ ! -d "$1" ]]; then
  echo "error: no bundle directory at $1 (did the bundler run?)" >&2
  exit 1
fi
bundle_dir="$(cd "$1" && pwd)"

fail() {
  echo "error: $*" >&2
  exit 1
}

# `fix_mode` is 1 for a file extracted from a package — packaging metadata can
# drop the executable bit — and 0 for the copy inside the `.app`, where a chmod
# would invalidate the bundle's code signature. Either way the file has to run:
# a CLI with the wrong arch or a placeholder packaging artefact fails here
# instead of at a user's first hook.
check() {
  local label="$1" path="$2" fix_mode="$3"
  [[ -f "$path" ]] || fail "$label does not ship the corral CLI (expected $path)"
  if [[ "$fix_mode" == 1 ]]; then
    chmod +x "$path"
  fi
  [[ -x "$path" ]] || fail "$label's corral is not executable: $path"
  if ! "$path" --version >/dev/null 2>&1; then
    fail "$label's corral does not run: $(file -b "$path" 2>/dev/null || echo 'unknown file type')"
  fi
  echo "$label: $("$path" --version)"
}

# First regular file matching `<dir>/*<suffix>`, or nothing. Plain globs (no
# arrays, no nullglob) keep this bash-3.2-safe, like stage-cli-sidecar.sh.
first_file() {
  local f
  for f in "$1"/*"$2"; do
    if [[ -f "$f" ]]; then
      printf '%s' "$f"
      return 0
    fi
  done
}

# Unmount a dmg mounted on $1, tolerating a busy volume (Spotlight/MDS racing
# the detach): retry for a few seconds, then fall back to a forced detach.
detach_mnt() {
  local tries=10
  while [[ $tries -gt 0 ]]; do
    hdiutil detach "$1" -quiet >/dev/null 2>&1 && return 0
    sleep 0.5
    tries=$((tries - 1))
  done
  hdiutil detach "$1" -force -quiet >/dev/null 2>&1 || true
}

if [[ "$(uname -s)" == "Darwin" ]]; then
  # Every macOS format present is inspected, like the Linux ones below: the
  # `.app` (written by `tauri bundle --bundles app` at `bundle/macos/Corral.app`)
  # and the `.dmg` (when the bundler produced one) are checked independently,
  # so a stale dmg next to a fresh app — or a dmg-only partial artifact dir —
  # can't slip through. At least one of them must exist.
  checked=0
  app_cli="$bundle_dir/macos/Corral.app/Contents/MacOS/corral"
  if [[ -f "$app_cli" ]]; then
    check app "$app_cli" 0
    checked=$((checked + 1))
  fi
  dmg="$(first_file "$bundle_dir/dmg" ".dmg")"
  if [[ -n "$dmg" ]]; then
    # Mount the first dmg on a private read-only mountpoint, run the CLI from
    # the app inside it, detach. The mountpoint lives in its own temp dir
    # under $work (not next to the bundle's `macos/` dir), so the CLI checked
    # is the one the image itself carries — the mount shadows the empty dir
    # and an image without a `Corral.app` fails the existence check instead
    # of resolving to a local copy.
    work="$(mktemp -d "${TMPDIR:-/tmp}/corral-verify.XXXXXX")"
    mnt="$work/mnt"
    # Installed before the attach so a mount failure (which exits via `fail`)
    # still removes the temp dir.
    trap 'detach_mnt "$mnt"; rm -rf "$work"' EXIT
    mkdir -p "$mnt"
    hdiutil attach "$dmg" -nobrowse -readonly -quiet -mountpoint "$mnt" || \
      fail "could not mount $dmg"
    check dmg "$mnt/Corral.app/Contents/MacOS/corral" 0
    detach_mnt "$mnt"
    rm -rf "$work"
    trap - EXIT
    checked=$((checked + 1))
  fi
  if [[ $checked -eq 0 ]]; then
    fail "no app or dmg under $bundle_dir — found neither \
$bundle_dir/macos/Corral.app nor a .dmg under $bundle_dir/dmg"
  fi
  exit 0
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/corral-verify.XXXXXX")"
trap 'rm -rf "$work"' EXIT
checked=0

deb="$(first_file "$bundle_dir/deb" ".deb")"
if [[ -n "$deb" ]]; then
  if command -v dpkg-deb >/dev/null 2>&1; then
    dpkg-deb -x "$deb" "$work/deb"
    check deb "$work/deb/usr/bin/corral" 1
    checked=$((checked + 1))
  elif [[ $require_all -eq 1 ]]; then
    fail "cannot inspect the .deb: dpkg-deb is not installed"
  else
    echo "warning: skipping the .deb check (dpkg-deb is not installed)" >&2
  fi
elif [[ $require_all -eq 1 ]]; then
  fail "no .deb under $bundle_dir/deb"
fi

rpm="$(first_file "$bundle_dir/rpm" ".rpm")"
if [[ -n "$rpm" ]]; then
  if command -v rpm2cpio >/dev/null 2>&1 && command -v cpio >/dev/null 2>&1; then
    (cd "$work" && rpm2cpio "$rpm" | cpio -idm --quiet)
    check rpm "$work/usr/bin/corral" 1
    checked=$((checked + 1))
  elif [[ $require_all -eq 1 ]]; then
    fail "cannot inspect the .rpm: rpm2cpio and cpio are both required"
  else
    echo "warning: skipping the .rpm check (rpm2cpio/cpio not installed)" >&2
  fi
elif [[ $require_all -eq 1 ]]; then
  fail "no .rpm under $bundle_dir/rpm"
fi

# The AppImage needs no tooling at all: extracting its payload works without
# FUSE (`--appimage-extract` doesn't mount anything), so it is the format this
# script can always inspect.
appimage="$(first_file "$bundle_dir/appimage" ".AppImage")"
if [[ -n "$appimage" ]]; then
  chmod +x "$appimage"
  (cd "$work" && "$appimage" --appimage-extract >/dev/null)
  check appimage "$work/squashfs-root/usr/bin/corral" 1
  checked=$((checked + 1))
elif [[ $require_all -eq 1 ]]; then
  fail "no .AppImage under $bundle_dir/appimage"
fi

if [[ $checked -eq 0 ]]; then
  fail "nothing under $bundle_dir could be inspected for a bundled corral CLI — \
install dpkg-deb or rpm2cpio+cpio, or check the bundler output above"
fi
