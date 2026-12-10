#!/usr/bin/env bash
# `beforeDevCommand` for `pnpm tauri dev` / `just run`'s sibling: build the
# `corral` CLI next to `corral-app`, then run the Vite dev server.
#
# Why this exists: sessions get `CORRAL_CLI` pointed at the CLI that sits
# beside the app binary (`bin::corral_cli_path`), and that's how an agent
# publishes review findings and renames its worktree. `pnpm tauri dev` does
# not build the CLI (only `just build` / `just bundle` do), so without this
# the sibling is whatever a stale `cargo build -p corral-cli` last left there —
# or, with none, the *installed* `/Applications/Corral.app` CLI, which writes
# to the live app's data dir. Keep the sibling current so a dev session's
# `$CORRAL_CLI review` hits this build, against this profile.
set -euo pipefail

cargo build -p corral-cli --quiet

# exec so Tauri's lifecycle signals reach Vite directly.
exec pnpm exec vite
