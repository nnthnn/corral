#!/usr/bin/env bash
# Bump corral's version across the three files that carry it, refresh
# Cargo.lock, commit the result, and tag the release.
#
#   ./scripts/bump-version.sh patch   # 0.1.0 -> 0.1.1
#   ./scripts/bump-version.sh minor   # 0.1.0 -> 0.2.0
#   ./scripts/bump-version.sh major   # 0.1.0 -> 1.0.0
#
# Flags (after the bump type):
#   --no-commit   edit the files + refresh Cargo.lock, but don't commit
#   --no-tag      commit (unless --no-commit) but skip tagging
#
# The version lives in exactly three places, and this script refuses to run if
# they've drifted apart (see AGENTS.md "Releasing"):
#   Cargo.toml                     [workspace.package].version
#   package.json                   "version"
#   src-tauri/tauri.conf.json      "version"
#
# Tags are annotated and named vX.Y.Z — the format the release workflow
# (.github/workflows/release.yml) triggers on.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

usage() {
  echo "usage: $0 <patch|minor|major> [--no-commit] [--no-tag]" >&2
  exit 2
}

[[ $# -ge 1 ]] || usage
bump_type="$1"; shift

case "$bump_type" in
  patch|minor|major) ;;
  *) usage ;;
esac

no_commit=0
no_tag=0
for arg in "$@"; do
  case "$arg" in
    --no-commit) no_commit=1 ;;
    --no-tag) no_tag=1 ;;
    *) usage ;;
  esac
done

cargo_toml="Cargo.toml"
pkg_json="package.json"
tauri_conf="src-tauri/tauri.conf.json"
# macOS bundle version (CFBundleVersion). Kept in step with the app version so
# every release gets a fresh CFBundleVersion — macOS caches a notification icon
# per bundle identifier and only re-resolves it when the version changes; a
# release that kept the old one would keep showing the stale cached icon.
macos_conf="src-tauri/tauri.macos.conf.json"

# --- read the current version (source of truth: the workspace package version) ---
cargo_version() {
  sed -n 's/^version = "\([^"]*\)".*/\1/p' "$1" | head -n1
}

current="$(cargo_version "$cargo_toml")"
if [[ -z "$current" ]]; then
  echo "error: couldn't read version from $cargo_toml" >&2
  exit 1
fi
if [[ ! "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "error: unsupported version '$current' (expected plain semver x.y.z)" >&2
  exit 1
fi

json_version() {
  sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$1" | head -n1
}

# The macOS config's `bundleVersion` (CFBundleVersion) — nested two levels under
# `bundle.macOS`, so it can't use `json_version`'s two-space "version" pattern.
macos_bundle_version() {
  sed -n 's/^      "bundleVersion": "\([^"]*\)".*/\1/p' "$1" | head -n1
}

# --- fail loudly if the three files have drifted apart ---
for f in "$pkg_json" "$tauri_conf"; do
  v="$(json_version "$f")"
  if [[ "$v" != "$current" ]]; then
    echo "error: version drift — $f has '$v' but $cargo_toml has '$current'" >&2
    exit 1
  fi
done
# `bundleVersion` is not part of the drift check: it only has to *change* on a
# bump so macOS re-resolves the icon. A branch whose macOS config predates it
# (or carries a different value) is still bumpable — it gets set to $next.

# --- compute the next version ---
IFS='.' read -r major minor patch <<< "$current"
case "$bump_type" in
  major) major=$((major + 1)); minor=0; patch=0 ;;
  minor) minor=$((minor + 1)); patch=0 ;;
  patch) patch=$((patch + 1)) ;;
esac
next="$major.$minor.$patch"
tag="v$next"

echo "bumping $current -> $next"

# --- edit the three files ---
# Replace the first occurrence of a literal string in a file, in place.
# awk rather than `sed -i`: BSD sed (macOS) has no `-i` without a backup
# suffix, reads the following argument as that suffix, and doesn't support
# GNU's `0,/re/` address range — so the GNU form silently breaks there.
replace_first() {
  local file="$1" old="$2" new="$3" tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/corral-bump.XXXXXX")"
  awk -v old="$old" -v new="$new" '
    !done && (i = index($0, old)) {
      $0 = substr($0, 1, i - 1) new substr($0, i + length(old))
      done = 1
    }
    { print }
  ' "$file" >"$tmp"
  cat "$tmp" >"$file"
  rm -f "$tmp"
}

# Cargo.toml: bump only the workspace.package version (the first `version =`
# line at the top of the file is it; dependencies use `version.workspace`).
replace_first "$cargo_toml" "version = \"$current\"" "version = \"$next\""
for f in "$pkg_json" "$tauri_conf"; do
  replace_first "$f" "\"version\": \"$current\"" "\"version\": \"$next\""
done
# macOS bundleVersion: rewrite whatever value is there (or add the key when
# the branch predates it), so every bump yields a fresh CFBundleVersion
# regardless of the starting value.
bundle_version="$(macos_bundle_version "$macos_conf")"
if [[ -n "$bundle_version" ]]; then
  replace_first "$macos_conf" "\"bundleVersion\": \"$bundle_version\"" "\"bundleVersion\": \"$next\""
else
  # Insert after the `signingIdentity` line, keeping the file's 6-space indent.
  # Add the comma the previous last member needs if it doesn't have one.
  tmp="$(mktemp "${TMPDIR:-/tmp}/corral-bump.XXXXXX")"
  awk -v line="      \"bundleVersion\": \"$next\"" '
    !done && /"signingIdentity":/ {
      if ($0 !~ /,[[:space:]]*$/) $0 = $0 ","
      print
      print line
      done = 1
      next
    }
    { print }
  ' "$macos_conf" >"$tmp"
  cat "$tmp" >"$macos_conf"
  rm -f "$tmp"
fi

# --- confirm the edits landed (a no-op replacement would otherwise only show
# up much later, as a tag on the old version) ---
if [[ "$(cargo_version "$cargo_toml")" != "$next" ]]; then
  echo "error: failed to bump $cargo_toml to $next" >&2
  exit 1
fi
for f in "$pkg_json" "$tauri_conf"; do
  if [[ "$(json_version "$f")" != "$next" ]]; then
    echo "error: failed to bump $f to $next" >&2
    exit 1
  fi
done
if [[ "$(macos_bundle_version "$macos_conf")" != "$next" ]]; then
  echo "error: failed to bump $macos_conf bundleVersion to $next" >&2
  exit 1
fi

# --- refresh Cargo.lock (cargo metadata rewrites the three workspace-member
# version entries so a `cargo build --locked` on the tag stays reproducible) ---
cargo metadata --format-version 1 >/dev/null
if ! grep -q "^version = \"$next\"$" "Cargo.lock"; then
  echo "error: Cargo.lock does not reflect $next after refresh" >&2
  exit 1
fi

if (( no_commit )); then
  echo "done — files edited and Cargo.lock refreshed; not committing (--no-commit)"
  exit 0
fi

git add "$cargo_toml" "$pkg_json" "$tauri_conf" "$macos_conf" "Cargo.lock"
git commit -m "chore: bump version to $tag"

if (( no_tag )); then
  echo "committed; not tagging (--no-tag)"
  exit 0
fi

git tag -a "$tag" -m "corral $tag"

echo
echo "bumped $current -> $next, committed, and tagged $tag"
echo "push with:"
echo "  git push origin HEAD"
echo "  git push origin $tag"
