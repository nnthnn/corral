#!/usr/bin/env bash
# Update the Homebrew cask in nnthnn/homebrew-corral to the dmg `just bundle`
# just produced, then publish it. Run this AFTER uploading that dmg to the
# GitHub release — the cask's sha256 is computed from the local file, so the
# bytes on GitHub and on disk have to be the same ones.
#
#   just bundle
#   gh release upload vX.Y.Z target/release/bundle/dmg/*.dmg
#   just release-cask
#
# Why a script rather than a hand-edited file: the cask pins both the version and
# the dmg's sha256, and a dmg is rebuilt (and so re-hashed) on every `just
# bundle`. A cask left pointing at an older hash fails for every user with
# "SHA256 mismatch" on install, which looks like a corrupt download and is hard
# to diagnose. One command keeps the two in step.
#
# The tap is a separate repo (github.com/nnthnn/homebrew-corral) because that is
# how Homebrew finds `brew install --cask nnthnn/corral/corral`. It is NOT
# submitted to homebrew-cask: that repo requires an automated release pipeline,
# and the .dmg is built by hand on a Mac (see AGENTS.md "Releasing").
#
# Flags:
#   --no-push   write and commit the cask, but leave the push to you
#               (`just release-cask --no-push`, or ./scripts/release-cask.sh --no-push)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

TAP_OWNER="nnthnn"
TAP_NAME="homebrew-corral"
TAP_SLUG="$TAP_OWNER/$TAP_NAME"
DMG="target/release/bundle/dmg"

push=1
case "${1:-}" in
  "") ;;
  --no-push) push=0 ;;
  *) echo "usage: $0 [--no-push]" >&2; exit 2 ;;
esac

fail() {
  echo "error: $*" >&2
  exit 1
}

# Version comes from tauri.conf.json, the file the bundled app actually carries
# (bump-version.sh keeps it, package.json and Cargo.toml in sync).
version="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' src-tauri/tauri.conf.json | head -1)"
[[ -n "$version" ]] || fail "could not read the version from src-tauri/tauri.conf.json"

dmg="$DMG/Corral_${version}_aarch64.dmg"
[[ -f "$dmg" ]] || fail "no $dmg — run 'just bundle' first (version $version)"

sha="$(shasum -a 256 "$dmg" | awk '{print $1}')"
[[ -n "$sha" ]] || fail "could not hash $dmg"

# The scratch dir is created up front because the gh probe below needs a place
# to keep gh's stderr, so its failure can be reported instead of discarded.
workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

# The dmg has to be on the release already, or the cask ships a dead URL. Check
# by hash too: a rebuilt dmg at the same version has different bytes, and the
# released asset is the only thing users will actually download — so a local
# file that merely shares the asset's *name* would make every install fail with
# "SHA256 mismatch", which reads as a corrupt download.
command -v gh >/dev/null || fail "gh is required"
tag="v$version"
asset="$(basename "$dmg")"
# `digest` is "sha256:<hex>" (or null on a release gh didn't populate one for),
# so ask for "name<TAB>digest" pairs and match the name here rather than
# building a jq select with an interpolated name.
if ! probe_out="$(gh release view "$tag" --repo "$TAP_OWNER/corral" --json assets \
    --jq '.assets[] | "\(.name)\t\(.digest // "")"' 2>&1)"; then
  # Don't fold this into the "upload it first" message below: a failed auth,
  # a rate limit or a missing release all look identical to a missing asset
  # once gh's output is discarded, and telling the user to re-upload a dmg
  # that is already there sent them nowhere. `workdir` is created before this
  # point. Capture stdout and stderr together so gh's message is reported
  # whatever stream it chose.
  fail "could not read the assets of release $tag: ${probe_out:-gh printed nothing}"
fi
asset_meta="$probe_out"
# Command substitution strips trailing newlines, so an empty listing arrives
# here as the empty string. Say so explicitly: gh exiting 0 with no rows (a
# release with no assets) is different from a listing that lacks our asset,
# and only the latter should send the user to `gh release upload`.
[[ -n "$asset_meta" ]] || fail "release $tag has no assets; upload $asset first"
# awk exits 0 whether or not it matched, so ask it to say which case it was.
match_line="$(printf '%s\n' "$asset_meta" | awk -F'\t' -v n="$asset" '
  $1 == n { print "found:" $2; hit = 1; exit }
  END { if (!hit) print "missing" }')"
case "$match_line" in
  missing) fail "$asset is not on release $tag yet — upload it first" ;;
  *) released="${match_line#found:}" ;;
esac
# `released` is "sha256:<hex>". A blank digest (release or gh predating GitHub
# populating it) means the hash can't be confirmed; that's a warning, not a
# reason to block the release.
if [[ -z "$released" ]]; then
  echo "warning: release $tag has no digest for $asset; cannot confirm it matches the local dmg" >&2
elif [[ "$released" == "sha256:$sha" ]]; then
  echo "release $tag: $asset matches the local dmg"
else
  fail "$asset on release $tag has a different hash than the local dmg
  local:    $sha
  released: ${released#sha256:}
Re-upload the local dmg (gh release upload $tag --clobber <file>) or rebuild."
fi

if gh repo view "$TAP_SLUG" >/dev/null 2>&1; then
  gh repo clone "$TAP_SLUG" "$workdir/tap" -- --quiet
else
  echo "creating $TAP_SLUG"
  gh repo create "$TAP_SLUG" --public \
    --description "Homebrew tap for Corral" >/dev/null
  gh repo clone "$TAP_SLUG" "$workdir/tap" -- --quiet
fi

mkdir -p "$workdir/tap/Casks"
cat >"$workdir/tap/Casks/corral.rb" <<CASK
cask "corral" do
  version "$version"
  sha256 "$sha"

  url "https://github.com/$TAP_OWNER/corral/releases/download/v#{version}/Corral_#{version}_aarch64.dmg"
  name "Corral"
  desc "Run parallel coding-agent sessions, each in its own git worktree"
  homepage "https://github.com/$TAP_OWNER/corral"

  depends_on arch: :arm64
  depends_on :macos

  app "Corral.app"

  zap trash: [
    "~/.config/corral",
    "~/.local/share/corral",
  ]
end
CASK

cat >"$workdir/tap/README.md" <<README
# Homebrew tap for [Corral](https://github.com/$TAP_OWNER/corral)

\`\`\`fish
brew install --cask $TAP_SLUG/corral
\`\`\`

Homebrew clears the quarantine flag on cask installs, so Corral launches without
the "unidentified developer" gate that the .dmg attached to a release hits (the
macOS build is ad-hoc signed, not notarized). Apple Silicon only.
README

# Catch a malformed stanza here, where the file is still generated, rather than
# after a user runs `brew doctor`. Note what this does and doesn't cover: it
# checks the cask's RuboCop style, but it does NOT catch deprecated DSL keys —
# `verified:` in the url stanza is a runtime `odeprecated` warning, not a style
# offense, and a cask carrying it passes `brew style` clean (verified against
# Homebrew on macOS). The template below is the only thing keeping that
# parameter out.
if command -v brew >/dev/null; then
  # Distinguish "the cask has offenses" from "brew style itself couldn't run":
  # a stale cask tap or a flaky network is reported as rejected-by-style
  # otherwise, which names a malformed stanza that isn't there.
  style_out="$workdir/brew-style.log"
  if ! (cd "$workdir/tap" && brew style Casks/corral.rb) >"$style_out" 2>&1; then
    cat "$style_out" >&2
    # RuboCop reports each offense as "path:line:col: Severity: [Cop]". Only
    # that means the cask is bad; anything else (a message about fetching the
    # cask tap, a Ruby exception, a timeout) is brew failing to run at all.
    if grep -qE '^[^:]+:[0-9]+:[0-9]+: [A-Z]: ' "$style_out"; then
      fail "brew style rejected the generated cask; not publishing it"
    fi
    fail "brew style could not run (network or tap problem?); not publishing"
  fi
else
  echo "note: brew not found, skipping the brew style check" >&2
fi

cd "$workdir/tap"
# `git diff` alone ignores untracked files, so a first run against a brand-new
# tap (cask and README never committed) looked "already up to date" and exited
# 0 having committed nothing. Status porcelain sees new files too.
if [[ -z "$(git status --porcelain --untracked-files=all)" ]]; then
  echo "cask already at $version ($sha)"
else
  git add Casks/corral.rb README.md
  git -c user.name="$(git config user.name || echo corral)" \
    commit -q -m "corral $version"
  if [[ "$push" == 1 ]]; then
    # Push over the gh credential helper rather than `git push`: a global
    # credential.helper pointing at a gh binary that has moved (e.g. the one
    # gh installed for you is not on the path its own git config expects) makes
    # plain `git push` fail with "could not read Username". gh is already
    # required above, so have it do the push.
    gh repo set-default "$TAP_SLUG" >/dev/null 2>&1 || true
    # The empty `credential.helper=` clears any globally configured helper
    # first, so a stale one (e.g. pointing at a gh binary that has since moved)
    # can't run ahead of gh's own and fail before the push.
    git -c credential.helper= \
      -c credential.helper="!$(command -v gh) auth git-credential" \
      push -q origin HEAD
    echo "published $TAP_SLUG: corral $version ($sha)"
  else
    echo "wrote the cask for $version ($sha); not pushed (--no-push)"
    echo "  tap checkout: $workdir/tap"
    trap - EXIT
  fi
fi
