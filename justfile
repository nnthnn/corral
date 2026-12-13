# Pass recipe arguments through to a shebang (`#!/usr/bin/env bash`) body as
# real argv, so `format` can read them as `"$@"` instead of a `{{files}}`
# interpolation that splits on whitespace — a path with a space in it then
# formats instead of being silently skipped. `{{param}}` interpolation still
# works everywhere else; this only adds `$@` for recipe-parameter names.
set positional-arguments

default:
    @just --list

# One-time bootstrap: install JS deps — including the `@tauri-apps/cli` Tauri
# CLI that `just bundle`/`bundle-check` call (the Rust toolchain is separate).
install:
    pnpm install

# Type-check + bundle the frontend only (tsc + vite build)
frontend:
    pnpm build

# The biome halves of `fmt-check` (check = format + assist) and `lint` (lint
# rules), split out so CI's frontend job — which installs no Rust toolchain —
# runs them without `cargo fmt`/`cargo clippy`, and `fmt-check`/`lint` call the
# same recipes instead of repeating the commands. Keeping the commands in one
# place is what stops ci.yml and this file drifting.
biome-check:
    pnpm exec biome check .

biome-lint:
    pnpm exec biome lint .

# Both biome passes — what CI's frontend job's Lint step runs.
frontend-lint: biome-check biome-lint

# The `corral` CLI ships as a Tauri sidecar. `tauri-build` resolves
# `bundle.externalBin` while *compiling* the app, and fails when the file is
# missing — so staging has to happen before the compile, which is what
# `build.beforeBuildCommand` in tauri.conf.json runs scripts/stage-cli-sidecar.sh
# for.
#
# `externalBin` deliberately lives in `src-tauri/bundle.conf.json`, not the base
# config, and is merged in only by the commands that actually bundle (below and
# .github/workflows/release.yml). That direction is load-bearing: the default
# config has no sidecar requirement, so `cargo check` / `cargo test` / `just
# run` / `pnpm tauri dev` work in a fresh checkout with no staged file and no
# `TAURI_CONFIG` override. The price is that a bundling command which forgets
# `--config` would succeed with no CLI inside — `beforeBundleCommand`
# (scripts/check-bundle-cli.sh) refuses that, and this file's bundling recipes
# run scripts/verify-bundled-cli.sh on the artifacts afterwards.
bundle_config := 'src-tauri/bundle.conf.json'

# Compile-check the whole Rust workspace (no sidecar needed)
check:
    cargo check --workspace

# Format Rust + frontend code in place
fmt:
    cargo fmt --all
    pnpm exec biome check --write .

# Format only the given files, in place (what the pre-commit hook runs).
#
# Runs from the repo root, so pass repo-relative paths. Paths arrive as real
# argv (`set positional-arguments`, read as `"$@"`), never through a
# `{{files}}` interpolation that would split on whitespace, so a name
# containing a space is formatted rather than silently skipped.
#
# The formatter setup lives here rather than in the hook: Rust goes through
# `rustfmt` (not `cargo fmt`, which formats every target rather than the files
# named) with the workspace edition read from Cargo.toml, because rustfmt
# invoked directly doesn't read it; frontend goes through `biome check --write`,
# which also applies assist actions (e.g. organizeImports) where plain
# `biome format --write` wouldn't.
#
# Formatters run per file so one unparseable file doesn't stop the rest from
# being formatted (and thus re-staged); the recipe still exits nonzero if any
# file failed.
#
# `biome.json`'s `files.includes` excludes `src-tauri`, and biome exits nonzero
# when every path it's given is ignored by its own config — so src-tauri files
# are dropped here rather than passed on to fail the commit.
format *files:
    #!/usr/bin/env bash
    set -euo pipefail
    edition=""
    failed=0
    for f in "$@"; do
        [[ -f "$f" ]] || continue
        case "$f" in
            *.rs)
                if [[ -z "$edition" ]]; then
                    edition="$(sed -n 's/^edition = "\(.*\)"/\1/p' Cargo.toml | head -n1)"
                    if [[ -z "$edition" ]]; then
                        echo "just format: could not read 'edition' from Cargo.toml" >&2
                        exit 1
                    fi
                fi
                rustfmt --edition "$edition" "$f" || failed=1
                ;;
            src-tauri/*) ;;
            *.ts | *.tsx | *.js | *.jsx | *.json | *.css)
                pnpm exec biome check --write "$f" >/dev/null || failed=1
                ;;
        esac
    done
    exit "$failed"

# Check formatting + assist actions (e.g. import order) without writing (CI)
fmt-check: biome-check
    cargo fmt --all -- --check

# Lint Rust (clippy) + frontend (biome) + the convention checks, warnings as
# errors.
#
# The two `conventions*` recipes below need ast-grep, which CI does not
# install: they are skipped with a notice when it's missing so `just ci` stays
# a faithful superset of what CI runs. Every invariant they check is also in
# AGENTS.md, so a contributor without ast-grep loses the *automation*, not the
# convention.
lint: biome-lint
    cargo clippy --workspace --all-targets --all-features -- -D warnings
    just conventions
    just conventions-test
    just command-registrations

# Project-specific invariants from AGENTS.md that clippy and Biome can't
# express (ast-grep rules in rules/, configured by sgconfig.yml).
conventions:
    #!/usr/bin/env bash
    if ! command -v ast-grep >/dev/null 2>&1; then
        echo "skip: conventions (ast-grep not installed — brew install ast-grep)"
        exit 0
    fi
    exec ast-grep scan --config sgconfig.yml

# Prove the convention rules still match what they claim: run them over
# rules/__fixtures__/ and assert exactly the lines marked `BAD:` are reported.
conventions-test:
    #!/usr/bin/env bash
    if ! command -v ast-grep >/dev/null 2>&1; then
        echo "skip: conventions-test (ast-grep not installed)"
        exit 0
    fi
    exec bash scripts/test-conventions.sh

# Every `#[tauri::command]` must be in generate_handler!, build.rs and the ACL;
# a missing one fails at runtime, not at compile time.
command-registrations:
    #!/usr/bin/env bash
    if ! command -v ast-grep >/dev/null 2>&1; then
        echo "skip: command-registrations (ast-grep not installed)"
        exit 0
    fi
    exec bash scripts/check-command-registrations.sh

# Run Rust + frontend test suites.
#
# The Rust half prefers `cargo-nextest` (`.config/nextest.toml`): it runs tests
# per-test rather than per binary, keeps going past the first failure so one run
# shows every broken test, and reports per-test timing. It's a drop-in for
# discovery — the same tests — so `cargo test` remains the fallback for a
# contributor who doesn't have it installed, and `just ci` still works either way.
test:
    #!/usr/bin/env bash
    set -euo pipefail
    if cargo nextest --version >/dev/null 2>&1; then
        cargo nextest run --workspace
    else
        echo "note: cargo-nextest not installed — falling back to cargo test" >&2
        echo "      (cargo install cargo-nextest --locked for the faster runner)" >&2
        cargo test --workspace
    fi
    pnpm test

# Anti-vacuity check for the convention rules: each rule declares an SG-COVERS
# anchor, and this fails when a rule stops matching the code it was written for
# (a rule that matches nothing looks exactly like a clean tree). See
# scripts/check-conventions.sh and rules/README.md.
#
# `rules/__fixtures__/` carries its own .ignore, so it stays out of every scan.
conventions-check:
    #!/usr/bin/env bash
    if ! command -v ast-grep >/dev/null 2>&1; then
        echo "skip: conventions-check (ast-grep not installed)"
        exit 0
    fi
    exec bash scripts/check-conventions.sh

# Compile the app exactly the way a bundle build does, then package it: the
# debug profile keeps this cheap-ish, `--bundles` limits the artefact to a format
# that needs no extra tooling (`.app` on macOS, `.deb` + dpkg-deb on Linux), and
# the result is opened up and run. This is what CI uses — it is the one step
# that exercises the whole chain the bundling commands rely on:
# `beforeBuildCommand` staging -> `tauri-build` validating -> the bundler
# copying the sidecar -> `--config` being present at all (without it the
# pre-packaging guard fails). An assertion about config text would pass whether
# or not any of that worked.
#
# The bundling recipes below are release builds and stay that way; this is
# deliberately not `just bundle --debug`.
#
# Staging runs once on its own first, in the debug profile, so a broken
# `stage-cli-sidecar.sh` (wrong path, missing target, bad triple) fails here and
# says so — rather than surfacing as an opaque `tauri-build` error mid-compile
# or, worse, as a verify error at the very end. `tauri build` then stages again
# via `beforeBuildCommand`; the script's `cmp` guard makes that a no-op.
bundle-check:
    TAURI_ENV_DEBUG=true TAURI_ENV_TARGET_TRIPLE=$(rustc -vV | sed -n 's/^host: //p') TAURI_CONFIG=$(cat {{bundle_config}}) bash scripts/stage-cli-sidecar.sh
    pnpm tauri build --debug --ci --config {{bundle_config}} --bundles {{ if os() == "macos" { "app" } else { "deb" } }}
    @bash scripts/verify-bundled-cli.sh target/debug/bundle

# Re-check the artifacts already in a bundle directory (e.g. after a failed
# verify step). Pass another dir for a universal build.
verify-bundle dir="target/release/bundle":
    bash scripts/verify-bundled-cli.sh {{dir}}

# Frontend coverage report (text summary + coverage/index.html)
coverage:
    pnpm test:coverage

# Visual test runner in the browser — watch mode, click-to-rerun, module graph
test-ui:
    pnpm test:ui

# Component gallery on the Vite dev server — preview.html, no Tauri shell.
# Dev-only and not yet trustworthy for PR markup (Linear DEV-82): the
# loading-skeleton example writes over the live `PrPane` store slice, so the
# real PR section degrades into skeletons too. A rough look, not a render.
preview:
    pnpm exec vite --open /preview.html

# Everything CI runs: formatting, lints, type-check, tests
ci: fmt-check lint check frontend test

# Gate for a frontend-only change: biome + tsc/vite + vitest, no Rust compile.
#
# This is the same frontend half of `just ci` minus compiling Rust, which is
# what makes it quick enough to run on every edit. Its steps are the same
# recipes `just ci` uses, so the two can't drift.
frontend-check: frontend-lint frontend
    pnpm test

# What the pre-push hook runs. Tests and the frontend build are left to CI.
verify-fast: fmt-check lint check

# One-time: point git at the tracked .githooks/ dir (pre-commit auto-formats
# staged files and folds the changes into the commit, pre-push runs the full
# `ci`). Shared config, so one run covers every worktree of this repo.
install-hooks:
    git config core.hooksPath .githooks
    chmod +x .githooks/*

# Build a real standalone binary fast, skipping the tauri-cli bundler (see CLAUDE.md).
# The CLI is built into the same profile dir, so `bin::corral_cli_path` finds it
# as a sibling of `corral-app` (which is what the session PATH relies on).
build: frontend
    cargo build -p corral-app --features tauri/custom-protocol
    cargo build -p corral-cli

# Same as `build`, but --release
build-release: frontend
    cargo build -p corral-app --release --features tauri/custom-protocol
    cargo build --release -p corral-cli

# Sidecar: `build.beforeBuildCommand` (scripts/stage-cli-sidecar.sh) builds the
# CLI for the target triple and stages it as a Tauri sidecar — Contents/MacOS/
# corral in the .app, /usr/bin/corral in the .deb / .rpm / .AppImage. It has to
# run before the app compiles, because `tauri-build` validates `externalBin`
# while compiling (once per arch for a universal build). `--config` is what
# turns `externalBin` on for this build only; see the top of this file.
#
# That cuts both ways: anything else that bundles — a hand-run
# `pnpm tauri bundle`, which packages an app compiled earlier — needs the same
# `--config`, or the packages build fine and ship no CLI at all. The release
# workflow checks the packaged copy (see its "Verify the bundled CLI" step) and
# its own command passes the flag; keep those call sites in sync.
#
# NO_STRIP (Linux only): tauri's linuxdeploy ships binutils 2.35, which faults
# on the `.relr.dyn` sections of modern (glibc >= 2.36) system libraries. It
# reports that as a contentless "failed to run linuxdeploy", *after* the .deb /
# .rpm have already been written, so only the AppImage goes missing. The
# trade-off is an unstripped (~115 MB instead of ~35 MB) AppImage; the release
# workflow builds on ubuntu-latest, whose older libraries linuxdeploy still
# strips. Forwarded through the child process, so an explicit NO_STRIP=0 wins.
# `os()`-scoped on purpose: linuxdeploy is the only thing that reads NO_STRIP,
# and macOS builds the .app / .dmg without stripping anything, so on a Mac this
# recipe stays `pnpm tauri build` plus the bundle config — no phantom Linux
# workaround on the command line.
#
# Full release build + platform bundling via tauri-cli — slow.
#
# macOS signing is `src-tauri/tauri.macos.conf.json`'s `signingIdentity: "-"`,
# not a step in this recipe: with no Developer ID configured, `tauri build` would
# otherwise leave the .app with only rustc's linker-stub signature and no
# `_CodeSignature`, which makes a downloaded copy fail Gatekeeper with "the disk
# image is corrupt — delete it". Tauri signs the app (and the nested CLI) itself
# *during* bundling, before it builds the dmg from it — so the dmg still gets
# Tauri's real installer window (background, icon layout, Applications drop
# target). Signing afterwards instead would mean the dmg already held the
# unsigned app, and rebuilding it by hand loses that window.
#
# That file is macOS-only on purpose (Tauri merges `tauri.<platform>.conf.json`
# automatically), so the Linux packages are unaffected. An `APPLE_SIGNING_IDENTITY`
# in the environment still wins over `"-"`, so the Developer ID +
# notarization path is unchanged.
bundle:
    {{ if os() == "linux" { "NO_STRIP=1 " } else { "" } }}pnpm tauri build --config {{bundle_config}}
    @bash scripts/verify-bundled-cli.sh target/release/bundle

# Both the app and the CLI must be fat: a universal app with an arm64-only
# `corral` inside still launches under Rosetta and then fails every hook with
# "bad CPU type in executable". The staging script builds both slices, stages
# each under its own triple (what `tauri-build` validates per arch) and lipos
# the fat `corral-universal-apple-darwin` (what the bundler ships); the `lipo`
# check below verifies every nested executable and prints the dmg path.
#
# Universal (arm64 + x86_64) macOS .dmg — not the release default.
universal:
    rustup target add aarch64-apple-darwin x86_64-apple-darwin
    pnpm tauri build --target universal-apple-darwin --config {{bundle_config}}
    bash scripts/verify-bundled-cli.sh target/universal-apple-darwin/release/bundle
    @echo "=== signatures (want 'satisfies its Designated Requirement' for each) ==="
    @codesign --verify --deep --strict --verbose=1 target/universal-apple-darwin/release/bundle/macos/Corral.app
    @echo "=== architectures per executable (want x86_64 arm64 for each) ==="
    @find target/universal-apple-darwin/release/bundle/macos/Corral.app -type f -perm +111 -print -exec lipo -archs {} \;
    @echo "=== dmg ==="
    @ls -lh target/universal-apple-darwin/release/bundle/dmg/*.dmg

# Regenerate the app icons from Buck's artwork (requires ImageMagick 7)
icons:
    ./scripts/make-app-icons.sh

# Re-render the macOS DMG window background (needs rsvg-convert + ImageMagick 7)
dmg-background:
    ./scripts/make-dmg-background.sh

# Build and run the standalone debug binary
run: build
    ./target/debug/corral-app

# Build and run against an isolated dev profile — a separate config + data dir
# (see scripts/run-dev.sh), seeded from the real one on first run, so testing a
# new setting can't touch the live app's files. Pass a name for another
# profile: `just run-dev my-feature`.
run-dev profile="dev": build
    CORRAL_DEV_PROFILE={{profile}} ./scripts/run-dev.sh

# Exercise the `corral` CLI, e.g. `just cli list`
cli *args:
    cargo run -p corral-cli -- {{args}}

# Bump the version and tag the release, e.g. `just bump patch` or
# `just bump minor --no-tag`. See scripts/bump-version.sh and the
# "Releasing" note in AGENTS.md.
bump type *flags:
    ./scripts/bump-version.sh {{type}} {{flags}}

# Point the Homebrew cask at the dmg `just bundle` just built and publish it to
# the tap. Run AFTER uploading the dmg to the GitHub release: the cask's sha256
# is computed from the local artifact, so the two must be the same bytes.
# `just release-cask --no-push` stops short of the push.
# See scripts/release-cask.sh.
release-cask *args:
    ./scripts/release-cask.sh {{args}}
