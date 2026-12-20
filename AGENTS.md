# AGENTS.md — corral

> Project context for coding agents, committed to the repo. opencode reads
> this natively; Claude Code picks it up via the committed `CLAUDE.md` shim
> (`@AGENTS.md`). Backlog items live in Linear (Dev team → "Corral"
> project), not in a repo file. Since this file is tracked, keep it free of
> secrets and anything personal.

## What corral is

A **Tauri desktop app for Linux and macOS** for running multiple parallel
coding-agent sessions, each isolated in its own git worktree. Each agent is a
real CLI process (Claude Code, OpenCode, or Pi) running in a PTY, shown in an
embedded terminal. There's also a `corral` CLI.

Windows is not supported yet: the code still assumes a Unix process model
(Unix-socket hooks, `symlink`'d `.claude` dirs, `/proc`-based process
tracking, `systemd-inhibit`/`caffeinate` sleep guards).

## Architecture

Cargo **workspace**:

```
corral/
├── Cargo.toml                    # workspace root
├── crates/
│   ├── corral-core/               # shared lib — the real logic
│   │   ├── config.rs               # worktrees root (default ~/corral) + feat/<x> conventions
│   │   ├── git.rs                  # shells out to git: status, changed_files,
│   │   │                           #   branch_changes, file_diff (no libgit2)
│   │   ├── files.rs                # gitignore-aware dir listing + file reads for previews
│   │   ├── project.rs              # registered projects + per-project icon candidates
│   │   ├── project_settings.rs     # per-project registry: provisioning rules, run command
│   │   ├── worktree.rs             # list / create / rename / remove + find_by_feature
│   │   ├── project_create.rs       # "New project": folder + `git init` + one empty commit
│   │   ├── detect.rs               # manifest parsing (package.json scripts, pyproject) for Run targets
│   │   ├── github.rs               # `gh` availability probe + per-repo capability (single probe)
│   │   ├── issue.rs                # GitHub issue listing for the ticket picker (via `gh`)
│   │   ├── linear.rs               # Linear API: search / recent issues (never finished ones)
│   │   ├── review.rs               # review scope: base branch + changed files for a self-review
│   │   ├── review_findings.rs      # findings published by `corral review` (keyed store)
│   │   ├── diagnostics.rs          # `corral doctor` report (incl. tiling-WM classification)
│   │   ├── paths.rs                # CORRAL_CONFIG_DIR / CORRAL_DATA_DIR resolution
│   │   ├── shell_env.rs            # macOS: merge the login shell's env into the GUI process
│   │   ├── secret.rs               # owner-only (0600) file holding the Linear API key
│   │   ├── worktree_notes.rs       # per-worktree free-text sidebar note (untracked)
│   │   ├── worktree_settings.rs    # per-worktree settings (human-readable title)
│   │   ├── agent_session.rs        # worktree -> last agent session id, per harness, `--resume`
│   │   ├── harness.rs              # which agent CLI a session runs (Claude / OpenCode v1/v2 / Pi)
│   │   ├── opencode.rs             # spawns/talks to a headless `opencode serve` per session
│   │   ├── pi.rs                   # installs the bundled pi status extension (--extension)
│   │   ├── hooks.rs                # Claude Code hooks -> real waiting/working status
│   │   ├── merge.rs                # rebase onto base + fast-forward + push
│   │   ├── pr.rs                   # push branch + open/update PR via `gh`
│   │   ├── checks.rs               # GitHub check-run status, PR comments/reviews, merge via `gh`
│   │   ├── caffeinate.rs           # systemd-inhibit while any session is running
│   │   ├── onboarding.rs           # system-prompt briefing for a freshly started agent
│   │   │                           #   (+ BROWSER_INSTRUCTIONS for OpenCode browser tools)
│   │   ├── names.rs                # auto-picked placeholder feature names
│   │   ├── settings.rs             # user app preferences (disk-persisted)
│   │   ├── bin.rs                  # resolve agent CLIs on PATH + the bundled `corral` CLI
│   │   ├── process.rs              # sum RSS across the process tree (sysinfo)
│   │   ├── natural.rs              # numeric-aware string ordering
│   │   ├── json_store.rs           # shared JSON-blob-on-disk primitives
│   │   ├── keyed_store.rs          # generic keyed JSON store (~/.local/share/corral)
│   │   ├── watch.rs                # which fs events matter for a watched worktree
│   │   ├── log_err.rs              # "log at warn, continue" ext trait
│   │   └── error.rs
│   └── corral-cli/                # `corral` binary (clap): new / list / open / done /
│                                   #   rename / config / project add|remove / awake /
│                                   #   review / doctor / notify-hook (+ `set` under config)
│                                   #   (shipped as a Tauri externalBin sidecar)
├── scripts/                       # build/test helpers, e.g. stage-cli-sidecar.sh
├── src-tauri/                     # Tauri v2 app
│   ├── src/lib.rs                  # bootstrap: command surface + window/localhost-plugin setup
│   ├── src/commands/                # command surface, split by domain
│   │   ├── worktrees.rs            # lifecycle + git-diff commands
│   │   ├── worktree_lock.rs        # the inter-process flock serializing lifecycle work
│   │   ├── projects.rs             # project list/registry commands
│   │   ├── project_settings.rs     # per-project provisioning-rule commands
│   │   ├── session.rs              # agent sessions in a PTY per worktree (Claude/OpenCode/Pi)
│   │   ├── provision.rs            # one-shot post-create setup (e.g. `pnpm install`)
│   │   ├── run.rs                  # long-lived "Run" command per worktree (Run tab)
│   │   ├── run_detect.rs           # best-effort dev-command auto-detection
│   │   ├── run_targets.rs          # Run-tab one-click targets: justfile recipes
│   │   │                           #   (else package.json scripts)
│   │   ├── pty_process.rs          # shared one-shot-PTY core (used by provision + run)
│   │   ├── settings.rs             # app-settings commands
│   │   ├── linear.rs               # Linear search/recent/issue + API-key commands
│   │   ├── issues.rs               # GitHub issue listing for the ticket picker
│   │   ├── fonts.rs                # system monospaced families for the terminal font picker
│   │   └── system.rs               # notify icon, clipboard paste, open editor/terminal,
│   │                               #   `window_chrome`, `memory_usage`, diagnostics copy
│   ├── src/logging.rs              # tracing setup
│   ├── src/files_cache.rs          # per-worktree cached `git ls-files`/`status` for the File tab
│   ├── src/hook_listener.rs        # Unix-socket listener for Claude Code hook callbacks
│   ├── src/opencode_events.rs      # opencode SSE stream -> session status (same sink as hooks)
│   ├── src/browser_host.rs         # opencode's browser.* RPC -> embedded browser backend
│   ├── src/browser_window.rs       # corral-owned WebKit browser window + child page webviews
│   ├── src/browser_agent.js        # injected in-page snapshot/input/console/network bridge
│   ├── src/idle_timeout.rs         # auto-stops sessions idle past the configured timeout
│   ├── src/pr_poll.rs              # periodic PR-state fetch per remote worktree
│   ├── src/conflict_poll.rs        # periodic `origin` fetch to keep conflict state fresh
│   ├── src/watch.rs                # watches project worktree roots for external changes
│   ├── src/worktree_watch.rs       # watches the currently-selected worktree for Changes pane
│   ├── build.rs                   # tauri_build::try_build + AppManifest (see below)
│   ├── capabilities/default.json  # ACL: plugin defaults + `allow-<command>` per command,
│   │                               #   with a `remote.urls` wildcard for the localhost origin
│   ├── bundle.conf.json           # `bundle.externalBin` (the CLI sidecar); merged only
│   │                               #   by bundling commands, via `--config`
│   └── tauri.conf.json            # productName "corral", id dev.corral.desktop
└── src/ + index.html              # React 19 + Zustand + Tailwind v4 frontend (Vite)
    ├── App.tsx                     # 3-pane shell: Sidebar, MainPane, ChangesPane,
    │                                #   plus full-window SettingsPanel beside them
    ├── store.ts                    # Zustand store — single source of frontend state
    ├── components/                 # Sidebar, MainPane, ChangesPane, RunPanel,
    │                                #   ProvisionPanel, SettingsPanel (one scrolling
    │                                #   page of sections), TerminalHost
    │                                #   (xterm.js), DiffViewer, dialogs, etc.
    ├── hooks/                      # useGlobalShortcuts, useHoverIntent, useDialogRef
    └── lib/                        # tauri.ts invoke wrappers, actions, event listeners
                                     #   (session/run/provisioning/worktree-watch/browser-preview/browser-state)
```

- **src-tauri package** is `corral-app`; its lib is `corral_app_lib`
  (`main.rs` calls `corral_app_lib::run()`).
- **Frontend ↔ backend**: `invoke()` calls Tauri commands; the backend streams
  agent/run/provision output and worktree-watch/status changes via
  `session-output`, `session-exit`, `session-status`, `run-output`,
  `provision-output`, `worktree-watch`, `browser-preview`, and `browser-state`
  events. The browser window loads the separate local `browser.html` entry, and
  its chrome page (tab strip/address bar) is the only webview with browser
  permissions; page webviews load remote URLs and get no capability.

### Conventions

- Main repos live wherever they're registered; worktrees go under a
  configurable root (default `~/corral`, `Settings.worktrees_root`) at
  `<worktrees_root>/<project>/<feature>`, branch `feat/<feature>`.
- `AGENTS.md` and the `CLAUDE.md` shim are tracked, so git ships them into
  every worktree. While the Claude harness is selected, worktrees also symlink
  `.claude` back to the main repo's `.claude` so settings/permissions are shared
  instead of drifting per-worktree (OpenCode/Pi worktrees don't get the link).
- Removing a worktree = `git worktree remove` then `git branch -d` (safe delete).
- Editor is Zed via its `zed` CLI (`zed -n <path>` — new window).
- Sessions are keyed `<project>/<feature>` — one agent per worktree.

## Build & run

The `justfile` is the command surface. `just --list` is authoritative; if a
command isn't worth a recipe, it probably isn't part of the workflow. Grouped
by intent — use these, not the `cargo`/`pnpm` commands underneath them:

```fish
# verify
just ci              # everything CI runs except bundle-check: the steps below
just check           # fastest compile signal: cargo check --workspace, no binary
just fmt-check       # formatting + assist (cargo fmt --check + biome check), no writes
just fmt             # same, writing the fixes
just verify-fast     # fmt-check + lint + check — what the pre-push hook runs
just lint            # clippy -D warnings + biome lint + the ast-grep convention checks
                     #   (conventions, conventions-test, command-registrations)
just test            # Rust (nextest, else cargo test) + vitest
just frontend        # tsc type check + vite build
just frontend-check  # frontend-only loop: biome + tsc/vite + vitest, no Rust compile
just bundle-check    # the real sidecar stage/compile/package/verify path, debug profile
just verify-bundle   # re-check artifacts already in a bundle dir
just conventions     # ast-grep rules over the tree (+ conventions-test, conventions-check)
just command-registrations  # each command in generate_handler!, build.rs, ACL

# run
just run             # build the frontend once, then run the desktop app
just run-dev         # same, against an isolated config/data profile
just preview         # component gallery on the Vite dev server (dev-only, SEE WARNING)
just test-ui         # vitest UI: watch mode, click-to-rerun
just coverage        # vitest coverage report + coverage/index.html

# release
just bundle          # full release build + platform bundling, slow
just universal       # arm64 + x86_64 macOS .dmg
just bump patch      # version bump + local commit + tag

# one-off
just install         # pnpm install — ONCE, then use the recipes above
just install-hooks   # point git at .githooks/ — ONCE per repo, shared by all worktrees
just format …        # format just the files named (what pre-commit runs)
just cli list        # exercise the corral CLI (any args)
just icons           # regenerate app icons (needs ImageMagick 7)
just dmg-background  # re-render the macOS DMG window background (see Gotchas)
```

`just ci` is the local equivalent of the CI workflow, not a second, different
gate: `.github/workflows/ci.yml` runs its commands as three parallel jobs
(`frontend`, `rust`, `bundle` — see Working agreements). `just bundle-check`
is the `bundle` job. `just frontend-lint` is the frontend job's lint step, and
`just ci` folds it into `fmt-check` + `lint`. `just ci` does **not** include
`bundle-check`, so a change to the sidecar/bundling path needs both.

> **Prefer `just run` over `pnpm tauri dev`.** A child process of the Vite dev
> server leaves the terminal in the DEC line-drawing charset on exit, so typing
> afterward comes out as gibberish (`stty sane` alone doesn't fix it — the
> charset needs `\e(B`). Manual recovery:
> `printf '\e(B\e[m\e[?25h\e[?1049l\e[?2004l'; stty sane` (or just `reset`).

> **Testing a new config setting? Use `just run-dev`.** It builds and runs the
> app against an isolated profile — its own config dir
> (`~/.config/corral/profiles/dev`) and data dir
> (`~/.local/share/corral/profiles/dev`) — seeded on first run from your real
> `settings.json` and `projects.json`, so the dev instance starts with your
> projects/worktrees and current settings, but anything you change can't
> clobber the live app's files (the running app keeps using the unscoped
> dirs). Pick a different profile with `just run-dev <name>`; delete its dir
> to start over. Under the hood this sets `CORRAL_CONFIG_DIR`/`CORRAL_DATA_DIR`
> (see `corral-core::paths`), which the `corral` CLI honors too — e.g.
> `CORRAL_CONFIG_DIR=~/.config/corral/profiles/dev corral list`. The override
> is corral-only, so the agent CLIs corral spawns still read their own real
> config (unlike redirecting `XDG_CONFIG_HOME`/`XDG_DATA_HOME`, which would
> also hide opencode's config from the dev instance).

> **`just preview` is a dev-only gallery and its PR section is currently
> wrong.** `preview.html` renders components without the Tauri shell (no
> `bootstrap()`/`invoke()`), so a component that talks to the backend can only
> look right there, not work. And the loading-skeleton example writes over the
> live `PrPane` store slice, degrading the real PR section into skeletons too
> (Linear DEV-82) — don't trust its PR output until that's fixed. Markup
> elsewhere in it is still the quickest way to check a component's layout.

> **`cargo build`/`cargo build --release` alone do NOT produce a real bundled
> build — use `just build`/`just build-release`/`just bundle` instead.**
> Tauri's `cfg(dev)` vs `cfg(not(dev))` split is driven by the `tauri` crate's
> own `custom-protocol` Cargo feature, which only `tauri-cli` (`pnpm tauri
> build` / `pnpm tauri dev`) sets automatically. A plain `cargo build`
> compiles the `cfg(dev)` branch regardless of `--release`, which tries to
> load the Vite dev server URL — if that's not running, you get a blank white
> window with "Operation was cancelled" that looks like a webview bug but is
> actually just a dead `localhost:1420`. `just build`/`just build-release` add
> `--features tauri/custom-protocol` for fast iteration on the real
> production code path without the full bundler (they also build the `corral`
> CLI into the same profile dir); `just bundle` runs the real `pnpm tauri
> build` release artifact.

Bootstrap: `just install` (once — it's `pnpm install`; re-run only after
`package.json`/`pnpm-lock.yaml` change), then `just install-hooks` (once per
repo — shared git config, so every worktree gets it). The hooks are recipes
too: pre-commit runs `just format` on the staged files, pre-push runs
`just verify-fast`. Everything after that is a recipe from the list above.

## Releasing

The version lives in **three files that must stay in sync** (all currently
`0.9.0`), and nothing ties them together automatically — bump them via the
script, not by hand:

- `Cargo.toml` → `[workspace.package].version` (feeds all three crates via
  `version.workspace = true`)
- `package.json` → `"version"`
- `src-tauri/tauri.conf.json` → `"version"` (what the bundled app + the
  footer's `vX.Y.Z` read via `@tauri-apps/api/app` `getVersion()`)

`Cargo.lock` refreshes itself (the script runs `cargo metadata` for that, so
`cargo build --locked` on the tag stays reproducible) and is re-checked
afterwards, so a failed refresh aborts before the commit rather than tagging a
stale lockfile. The `"0.1.0"` strings in `App.test.tsx` / `Sidebar.test.tsx`
are just `getVersion` mocks and don't need bumping.

`scripts/bump-version.sh` runs from a Linux *or* macOS checkout, so it edits
the files with `awk` instead of `sed -i`: BSD sed has no `-i` without a backup
suffix (it reads the next argument — the script expression — as that suffix)
and no GNU `0,/re/` address range, which made `just bump` fail on a Mac with
`sed: invalid command code`. The `awk` helper replaces the *first* occurrence
of the literal version string: in `Cargo.toml` that is
`[workspace.package].version`, and in the two JSON files the indented
`"version":` line. It re-reads all three files afterwards and aborts if any
didn't change, so a future platform difference fails loudly instead of tagging
the old version.

Release flow:

```fish
just bump patch     # or minor / major — edits the 3 files, refreshes
                    # Cargo.lock, commits, and tags vX.Y.Z locally
git push origin HEAD
git push origin vX.Y.Z   # pushes the tag, which triggers the Release workflow
```

The `.github/workflows/release.yml` workflow runs on `v*` tag pushes, builds
the Linux bundles, and publishes them in one GitHub Release:

- **Linux** (`ubuntu-latest`): `.deb` / `.rpm` / `.AppImage`.

The tag is re-verified against the Cargo.toml version before bundling. Use
`--no-commit` / `--no-tag` on the script to stop short (e.g.
`just bump patch --no-tag`).

**CI does not run on a tag push.** `ci.yml` triggers on `push: branches:
[main]` and `pull_request`, and `branches` doesn't match a tag ref — so
pushing `HEAD` and the tag together produces two unrelated runs: CI on `main`
and Release on the tag. That's deliberate (the tag always points at the bump
commit, which CI just ran on `main`), and there's nothing to "fix": the
`Release` run is the only thing that builds the release profile, so adding CI
to tags would only re-run checks the commit already passed.

**The `publish` job's `files:` glob has broken the release twice — don't
re-derive it from guesswork.** With the single `linux-bundles` artifact,
`download-artifact` extracts two levels down:
`artifacts/{deb,rpm,appimage}/Corral_…` (the bundle's own subfolders, straight
from the upload's `path:`), with no `linux-bundles/` component: the nesting
under `path/<artifact name>/` only happens when there are *several* artifacts
and `merge-multiple` is false. A shell/action glob `*` never descends, so a
`files:` glob reaches those directories and stops. The history:

- **v0.8.0** uploaded nothing and the step still *succeeded*: `files:
  artifacts/*` matched the `deb/`/`rpm/`/`appimage/` directories, and
  `fail_on_unmatched_files` defaulted to `false`; the release went out with no
  Linux packages.
- The fix that followed added `artifacts/*/*` (one level further, which does
  reach the files) and `fail_on_unmatched_files: true`, but wrote down a
  nesting rule (`artifacts/<artifact name>/…`) that the action doesn't use for
  one artifact; the v0.8.0 tag itself predates that commit.
- **v0.9.0** failed at `publish` with "Pattern 'artifacts/\*' does not match
  any files" — the first entry matched only directories, and the new
  fail-on-empty turned that into a hard failure.

The fix is to stop globbing the download layout: a `Collect bundles` step
`find`s every `.deb`/`.rpm`/`.AppImage` anywhere under `artifacts/` into a flat
`packages/`, asserts each of those three formats is present (not an exact
count, so an extra bundle doesn't break every later tag), and
`action-gh-release` takes `packages/*`. Keep that shape — a `files:` glob that
mirrors the artifact layout will drift again. If `publish` ever fails, check
whether the `linux` job's artifact survived: the bundles are fine and `gh run
download <run-id> -n linux-bundles` followed by `gh release create vX.Y.Z
--generate-notes <files>` publishes them without a ~10-minute rebuild.

**macOS is built by hand, not in the release workflow.** macOS runners are the
one standard runner GitHub does *not* make free on a public repo (a 10×
multiplier against an included allowance a GitHub Free user account doesn't
have), so a `macos-14` job dies at scheduling with zero steps run — which
takes the whole run down to `cancelled` and stops Linux publishing, since
`publish` needs it. There is no free tier to wait for. To ship a `.dmg`:

```fish
# On a Mac, from the tagged checkout (fresh one? `just install` first):
just bundle                      # host arch — arm64 on Apple Silicon
just universal                   # arm64 + x86_64 (app *and* bundled CLI)
gh release upload vX.Y.Z target/release/bundle/dmg/*.dmg
gh release upload vX.Y.Z target/universal-apple-darwin/release/bundle/dmg/*.dmg
```

Two dmgs is the point: `just bundle` writes `Corral_<version>_aarch64.dmg` and
`just universal` writes `Corral_<version>_universal.dmg`, in separate target
dirs, so both can be uploaded side by side. The universal one is **not** the
default: Apple stopped selling Intel Macs in 2023, and an arm64-only app fails
loudly on an Intel Mac (it won't launch), which is preferable to a universal
build whose CLI is thin — that launches under Rosetta and then silently loses
every hook-driven feature (`bad CPU type in executable`). So any universal dmg
must be fat all the way down: `scripts/stage-cli-sidecar.sh` lipos the CLI and
`just universal` prints `lipo -archs` for every nested executable (`x86_64
arm64` for each, or the build is wrong).

There is no macOS job in the release workflow at all — the `.dmg` is always a
manual build on a Mac. macOS signing + notarization is opt-in via repository
secrets (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`,
`APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`); for a
local `just bundle` they're read from the environment, and with none set the
dmg is unsigned and needs Gatekeeper's right-click → Open on first launch.
Because the dmg is only built locally, nothing in CI packages the macOS
sidecar — if `stage-cli-sidecar.sh` or `build.rs` breaks only on macOS, the
manual build is where it shows up.

There is deliberately **no macOS job in `ci.yml`**: it would never run, and a
green check that silently means "macOS was never compiled" is worse than none.
`cfg(target_os = "macos")` code is therefore only compiled when someone builds
on a Mac — keep that in mind when touching `caffeinate.rs` or `shell_env.rs`.

**The gap runs both ways, and the same absence of local signal hides each
side.** CI compiles Linux, so a *Linux-only* break shows up there while a
developer on a Mac sees green locally; and a **macOS-only API called from shared
code** compiles perfectly on the Mac and fails CI. That second one bit the
custom title bar (DEV-104): `WebviewWindowBuilder::title_bar_style` and
`hidden_title` are `#[cfg(target_os = "macos")]` *methods*, so a chain like
`.decorations(..).title_bar_style(..).hidden_title(..)` is valid only on macOS —
and passing `cfg!(target_os = "macos")` as the *argument* doesn't help, because
it's the method that's missing, not its parameter. The fix is to build the
window into a `let`, then apply the platform-only methods inside a
`#[cfg(target_os = "macos")]` block. Two follow-ons:
- That makes `let mut builder` `mut`-unused on every other platform, which
  `-D warnings` turns into a build failure — hence
  `#[cfg_attr(not(target_os = "macos"), allow(unused_mut))]` on the `let`.
- **Check the vendored Tauri source before trusting a builder method to be
  portable.** The forks are pinned by git `rev` in `[patch.crates-io]`
  (`Cargo.toml`, mirrored in `Cargo.lock`), *not* by tag name, so the checkout
  directory has no tag in it: `~/.cargo/git/checkouts/tauri-patched-*/<rev>/`
  (`d03f2db…` for `nnthnn/tauri-patched`, `477a0fd…` for
  `nnthnn/wry-patched`); the stated basis of each fork (`tauri-v2.11.4`,
  `wry-v0.55.1`) is in the `Cargo.toml` comment. To avoid depending on the git
  cache at all, `cargo vendor` into a temp dir and grep there.
  In that source, `title_bar_style`, `hidden_title`, `app_theme`, `effects`
  and friends are macOS-only: `grep -B3 "fn <method>"` shows the `cfg` in
  one line.

That gap has also hidden real breaks: `corral-core` linked
tokio only for Linux, so `secret::tests` failed to compile on macOS; and
`settings::tests` once installed a mock with a `keyring_core` default store,
which the backend never consulted, so the test silently used the real
login Keychain (and blocked on a password prompt). The lesson both times:
**a test that assumes the host will behave a certain way needs to control it,
not hope for it.** Today `secret` is plain file I/O against the config dir
passed in, so a test's `tempfile::tempdir` *is* the whole store — no mock, no
env var, nothing on the host to control.

`kill_opencode2_children`'s marker test is the second case, and the most
instructive. It asks "can `ps -E` see a marker-bearing process?", which on
macOS is a question about **how the querying process was launched**, not about
corral: a normal `.app` launch can see its children (verified against a real
dev instance — sessions end cleanly with no leaked `opencode serve`), while a
loose `cargo test`/nextest binary gets no environment back from `ps -E` for
anything it spawns, at any point in its lifetime. So the test is now split: a
pure `pids_from_ps_snapshot` test covers the matching logic everywhere, and the
end-to-end kill is skipped with an explanation when the marker isn't observable
(`marker_discovery_works_here`). **Don't "fix" a skip like this by asserting
the platform property instead** — that is what made it red here for a feature
that works. Splitting it also caught a real macOS bug the old test could never
see: matching was a plain substring, so killing session `abc` also killed
`abcdef` and `abc-other-user`.

**Swapping `ps -E` for `sysinfo::Process::environ()` does not lift that
skip**, even though it looks like it should (DEV-99 proposed exactly that, to
make the kill testable everywhere). Verified 2026-12-13 on macOS by probing
from a nextest binary: `environ()` comes back empty for a child it spawns,
while sysinfo sees the same pid fine — so this is the same per-process
visibility gate as `ps -E`, not a parsing detail. `KERN_PROCARGS2` is what
sysinfo reads underneath, and it's gated identically; giving the child its own
session (`setsid`, matching the `serve --stdio` re-parenting the feature
actually handles) changes nothing. Whatever the gate is keyed on, it's not the
process-tree link. So `environ()` would still have to be paired with a skip on
macOS — do it for the exact-match ownership check on Linux if it ever pays
for itself, not for the test.

## Gotchas / hard-won lessons

- **Long-running background work must use `corral awake`.** Corral's own
  sleep inhibitor follows the in-memory session status, so a worker detached
  from the harness (`setsid`, `nohup`, a background shell that outlives a
  restart) is invisible to it. The onboarding prompt tells agents to wrap the
  long-running command itself in `corral awake -- <command>`, which holds
  `systemd-inhibit` on Linux, `caffeinate` on macOS, or
  `SetThreadExecutionState` on Windows for the worker's lifetime. Wrap the
  worker, not a launcher that exits immediately.
- **Credential storage is `corral-core::secret`, not `Settings`.** Anything
  secret goes through `secret::set/get/clear` with the config dir, never into
  `settings.json` (which is re-serialized on every toggle and snapshotted to
  `.bak`). Every store file and backup is written `0600`.
- **`Settings` must never regain a credential field.** The one exception is
  `linear_api_key`/`linear_api_key_set`, which exist so Settings can say
  whether a key is stored; the value itself only crosses that boundary through
  `secret`. `rs-credential-inline` reports any credential-shaped field outside
  `Settings`; the `linear_api_key`/`linear_api_key_set` pair is the audited
  exception there (the value never leaves `secret`, and `Settings` only says
  whether one is stored). The rule's four current hits are all audited
  exceptions — opencode's per-launch generated server password
  (`browser_host.rs` ×2 and `corral-core/src/opencode.rs`) plus the
  `CORRAL_OC2_TOKEN` field in `commands/session.rs` — and each rule's
  `SG-COVERS` line pins its hit count, so a new one fails `just lint`.
- **`create_project` (and anything else doing real work) must be `async` +
  `spawn_blocking`.** A non-`async` `#[tauri::command]` body runs inline on
  the GTK main thread (`create_ipc_handler` → `on_message` →
  `run_invoke_handler`), so disk/git work freezes the whole UI.
  `create_project` was one of these: `git init` + commit + a settings reload
  ran inline.
  The sweep since then covers the other settings/credential commands
  (`get_settings`, `save_settings`, `linear_key_storage`), project lifecycle
  (`add_project`, and `remove_project` — whose `worktree::list()` is the same
  full `git status` scan `list_worktrees` was converted for), and
  `rename_worktree`.
  - **An `async` command's body is a Tokio task, so `spawn_blocking` is not
    optional there either** — anything blocking left in the body stalls a
    pool worker for its duration. `save_settings` therefore puts its
    `sync_caffeinate` reload *inside* the `spawn_blocking` closure rather than
    after it, and `remove_project`'s per-worktree teardown (killing children,
    then the flock-guarded session/note stores) is a `spawn_blocking` body of
    its own.
    That's why the three registries (`SessionRegistry`, `provision::Registry`,
    `run::Registry`) are cheaply cloneable via `handle()`: a `State` borrow
    can't cross into the closure, a clone can.
  - **`kill_session_best_effort` is reachable from a blocking thread** and its
    browser-host teardown is a window operation, so it hops to the main thread
    with `run_on_main_thread`. `remove_worktree` was already calling it from
    an `async` command before that fix.
  Synchronous **by design**: the per-keystroke session hot
  path (`write_session`/`resize_session`/`attach_session`, where a thread hop
  costs more than the work). The `browser_*` window commands are a third
  case: `browser_ui_ready`/`browser_ui_bounds`/`browser_refresh_titles` are
  `async` + `spawn_blocking` because their bodies have to wait on the webview
  (see the `getter!` note below). Synchronous **and still wrong**, all doing
  real I/O inline on the main thread but each cheap and off any tight path:
  `project_icon` (icon-directory scan + `fs::read` + base64 up to
  `MAX_ICON_BYTES`, an animated GIF can be ~1 MB), `save_project_settings`
  and `rerun_provision` (a whole-file `projects.json` read, the latter via
  `project_settings::get`), and `start_run` (that read plus, when the command
  changed, a locked read-modify-write). All four are per-gesture, not
  per-event, so none freezes a loop; convert them if one starts being called
  from a watcher or a list. Add the next one here when you find it.
  **Already fixed** (do not re-list them here): `revert_file`, `memory_usage`,
  `resolve_run_command` and `list_run_targets` are `async` +
  `spawn_blocking` — DEV-58 / DEV-62 / DEV-59, the last two because run
  detection now shells out to `cargo metadata`. DEV-57 / DEV-60 / DEV-61
  finished the sweep: `branch_changes`, `file_diff`, `list_worktree_dir`,
  `read_worktree_file`, `send_notification` (the blocking DBus/Linux
  `show()` call now runs inside `spawn_blocking`, with only the action-waiting
  thread still spawned afterwards), `save_pasted_image` and
  `save_text_attachment` (the last two keep a synchronous `write_*` helper so
  their unit tests don't need a runtime).
- **Clearing per-worktree state goes through
  `worktree::clear_worktree_state(keys)`.** All three stores (session ids,
  notes, titles) have to be cleared together — `remove` and project removal
  both learned that the hard way, once for `--resume` and once for titles
  surviving a project re-add. It clears each store in one locked write via
  `KeyedStore::remove_keys`, so don't reintroduce a per-worktree `set(key, "")`
  loop: that's one flock + full re-read/re-serialize per key.
- **Rust changes need a full app restart.** Vite HMR only reloads the
  frontend; new/changed Tauri commands or Rust logic won't take effect until
  the binary rebuilds (e.g. `just run`). Frontend-only changes hot-reload
  live.
- **pnpm build scripts:** esbuild's postinstall is allow-listed in
  `pnpm-workspace.yaml` (`allowBuilds: { esbuild: true }`). pnpm 11 moved this
  out of `package.json`.
- **`pnpm-lock.yaml` is two YAML documents under pnpm 12, and the first one is
  load-bearing.** Because `package.json` pins `packageManager: pnpm@12.x`, pnpm
  writes a *boot document* (`configDependencies` + `packageManagerDependencies`,
  plus the `@pnpm/exe.*` resolutions) ahead of the project document, and both
  carry `lockfileVersion: '9.0'` — see <https://pnpm.io/lockfile>. It is not
  corruption, and a single-document reader will think the project has no
  dependencies. `pnpm install --frozen-lockfile` fails with
  `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE` ("Cannot update
  packageManagerDependencies … because the lockfile is not up to date") when the
  boot document is missing or its pin doesn't match, which is how the v0.7.0
  Release run died while local installs still passed (a locally self-managed
  pnpm considers its own version already resolved). Regenerate with
  `pnpm install --lockfile-only` (one of the few commands with no `just`
  recipe — it isn't a habitual step) and commit the two-document result; do not
  "fix" it with `pmOnFail: ignore` / `manage-package-manager-versions=false`,
  which only silences the check by making pnpm stop enforcing the pin.
- **Every Tauri command must be registered** in `generate_handler![...]` in
  `lib.rs` *and* in the `AppManifest::commands` list in `build.rs` *and* needs
  its `allow-<command>` permission in `capabilities/default.json`. Three
  places, one source of truth — see the `check-command-registrations.sh` note
  under the webkit2gtk workarounds below.
- **`gh` availability is probed once, in `corral-core::github`.** Every GitHub
  feature is a `gh` subprocess, and a missing or signed-out `gh` used to be
  invisible: `read_pr` maps the failure onto `Ok(None)` (a "no pull requests
  found" stderr), so the PR tab just never appeared, exactly like a branch with
  no PR (DEV-69). `github::probe()` (cached 60s) answers present/version/auth;
  `github::capability(repo)` adds a per-repo `no_remote` verdict, which is
  *benign* — callers stay quiet for it instead of blaming the user's `gh`.
  `diagnostics::collect` uses the same probe for `doctor`'s `tool:gh` row (it
  redacts the path itself), so the two can't describe one machine differently.
  Surfaces: `github_capability` (Tauri command) → `AppState.github`, read by
  Settings' GitHub section, the `TabBar` notice + `PrPane` empty state
  (`githubPrHint` — only for a fixable state on a worktree with a remote, and
  never once `prRecordKnown` has an answer), the header warning, and the
  "Prepare a PR" pre-flight (blocks only `missing`/`unauthenticated`/`broken`,
  not an unprobed machine — the agent may be racing a sign-in).
  - **`AppState.github` is one slot, so it is tagged with the project it
    answers for** (`{ project: string | null, cap }`, `null` = the machine-wide
    question). Probes settle out of order — worktree A's can land after the
    user is on B — so a worktree-facing surface must read it through
    `githubFor(slot, project)` and never assume it describes the current
    selection. Settings reads the slot directly, because it is the surface
    that deliberately shows the machine-wide answer.
  - `fetchGithubCapability` reuses an answer for 60s **per question**
    (`inFlight`/`settled` maps keyed by project), because selection asks on
    every switch; `forgetGithubCapability()` is what Settings' Re-check calls
    so "I just ran `gh auth login`" is not answered from that window.
- **A non-`async` `#[tauri::command]` body runs on the main thread, and
  anything that waits on the webview there deadlocks.** tauri-runtime-wry's
  `send_user_message` dispatches inline when it's called on the main thread,
  and `getter!`-based calls (`eval_with_callback`, `is_visible`, `url`, …)
  then park on a channel waiting for the main loop to take the *next*
  message — which the main loop can't do, because it's inside the handler
  that's blocking. `browser_refresh_titles` hung the whole app this way on
  the chrome page's first 2-second title poll, with the stack sitting in
  `BrowserWindow::refresh_titles`. A plain `send_user_message` (e.g.
  `set_bounds` → `apply_active`) doesn't deadlock but still blocks the
  caller, so it belongs off the main thread too. Both shapes are `async` +
  `spawn_blocking` in `browser_host.rs`; keep new `browser_*` commands that
  touch a webview that way, and don't "simplify" one back to a sync body.
- **Notifications on Linux:** do NOT gate `sendNotification` on the JS
  permission API (`isPermissionGranted`/`requestPermission`) — on Linux desktop
  it reports "not granted" even though the DBus send works. Request permission
  best-effort, then always attempt the send. The app logo is embedded and
  written to the cache dir via the `notify_icon` command.
- **Notifications on macOS:** `send_notification` must call
  `notify_rust::set_application(bundle_id)` before the first `show()` (see
  `init_notification_bundle` in `commands/system.rs`). Otherwise
  mac-notification-sys's one-time init looks up an app literally named
  `use_default` via AppleScript, and macOS answers "app not found" with a
  system-wide "Choose Application — Where is use_default?" panel (once per app
  run, on the first notification), then attributes the notification to Finder.
  Call it with `dev.corral.desktop` from the config identifier, or
  `com.apple.Terminal` when the binary isn't inside an `.app` bundle (a `just
  run` / `just build` / `pnpm tauri dev` binary) — claiming Corral's identifier
  from a loose binary makes macOS hand the notification's click to the
  *installed* copy, so unbundled builds use Terminal, the same attribution
  tauri-plugin-notification uses in dev.
- **The macOS notification banner icon is cached by bundle id + version, and
  can go stale after a local build** ("again"!). `NSUserNotification`'s private
  `_identityImage` (`mac-notification-sys`'s `app_icon`) is ignored on current
  macOS: the banner's left-side tile is resolved through LaunchServices by
  bundle identifier and drawn from IconServices' cache. Two things went wrong
  and both must stay fixed:
  1. **Stale LaunchServices records.** Months of local `tauri build`s, worktree
     bundles and mounted DMGs left ~106 `dev.corral.desktop` records, including
     mounted `/Volumes/dmg.*` copies from before the red-tile icon (v0.7 with
     the old transparent Buck cut-out). A lookup could land on one of those and
     show the old icon. `lib.rs` now runs `notification_registration` at
     startup: `lsregister -f` on the running bundle, then `lsregister -u` for
     every *other* record with our identifier.
  2. **The icon cache is keyed on the bundle version.** Even with the stale
     records gone, Notification Center keeps the corrupt/old cached bitmap
     for `dev.corral.desktop` at the same `CFBundleVersion` (it logs
     `iconservice… Failed to read bitmap image from cache data` and falls back).
     `src-tauri/tauri.macos.conf.json` therefore carries
     `bundle.macOS.bundleVersion` (→ `CFBundleVersion`), and
     `scripts/bump-version.sh` bumps it with the app version — a fresh version
     forces IconServices to re-resolve the bundle's icon. Dev never hit this
     because a loose binary (`just run`) posts as `com.apple.Terminal`.
  If a release still shows the old icon after a bundle-version bump, clear the
  system icon cache once: `sudo rm -rf /Library/Caches/com.apple.iconservices.store`
  and `killall NotificationCenter` (rebuilds automatically).
- **The macOS Dock badge tracks *notifications*, not session state.** It is set
  in `notify()` (`lib/notifications.ts`), so anything that sends a notification
  badges the icon. It is a boolean, and it clears in exactly one place:
  `App`'s `useClearBadgeOnFocus`, on the *window* focus edge (Tauri's
  `onFocusChanged`; the DOM `focus` event bubbles up from inner elements, so it
  would fire when you tab between a button and the terminal). Coming back to
  the app answers it, whatever is selected.
  - **`selectWorktree` deliberately does not clear it.** A selection is not
    proof the user looked: `closeSession`'s focus restore, a failed removal's
    re-focus, and the join after `corral new` all select programmatically, the
    last of them right when a fresh session's onboarding prompt makes the agent
    wait and notify. Clearing there would dark the dot for the one notification
    the user never saw. If a new caller needs the badge gone, focus the window;
    don't add a second clear path.
  - Don't "improve" it by recomputing a count from `sessions`/`worktrees`. That
    version existed first and could never light up when one worktree was being
    watched, because the only ready-made predicate (`wantsAttention`) excludes
    the selected one (it also starts unselected, but drops the count to zero
    the moment the user clicks the notifying row).
  - The backend call is a plain Cocoa `NSApp.dockTile.setBadgeLabel`
    (`commands/system.rs`); it logs a warning if macOS refuses the label (which
    happens only for an accessory-policy process, i.e. no Dock tile at all).
    The call is queued with `app.run_on_main_thread`, because **"non-`async`"
    does not mean "on the main thread"** here: `respond_async_serialized` runs
    every command on Tokio, and `NSDockTile` asserts on the main thread in debug
    and can drop the call in release. (The main-thread claim in the "non-`async`
    body" notes under "Gotchas" describes the GTK/Linux IPC path, not Cocoa.)
- **`hook_listener` removes a stale socket only after creating its directory.**
  The removal used to run before `create_dir_all` with its error discarded, so
  on the path where the directory didn't exist yet nothing was cleaned up; a
  leftover socket (a reused pid) then made `bind` fail and silently disabled
  every status hook for that run. If hooks ever stop arriving while Claude
  runs, check that log line first.
- **macOS app icons have to be opaque full-bleed art.** macOS 26 Tahoe
  composites any icon with transparency onto its own light glass tile — that's
  why Buck showed up inside a white-ish cube in the Dock, Launchpad, and the
  DMG window even though `icon.icns` held a clean cutout. A pre-Tahoe Big Sur
  squircle with transparent corners doesn't help: the system puts a white tile
  behind it and insets the artwork inside that. Fill the whole 1024 canvas
  (background included) and let macOS mask it into its squircle; older macOS
  shows the square tile as-is. `just icons` regenerates the set from
  `src/assets/buck/buck-head-threeq-front.png` via `scripts/make-app-icons.sh`
  (needs ImageMagick 7), writing `src-tauri/icons/icon-source.png` as the
  tracked source. That script deliberately leaves `docs/assets/icon.png`
  alone: the README and landing page use that transparent Buck cut-out as the
  marketing mark, since it reads better without a tile at logo sizes.
- **The macOS DMG window background is generated, and its art layer is not
  reproducible from a clean checkout.** `just dmg-background`
  (`scripts/make-dmg-background.sh`) composites three layers into
  `src-tauri/dmg/background{.png,@2x.png,.tiff}`: `scene.png` (muted with
  `-modulate 95,60` and cropped so the painted corral lands under the
  Applications drop spot), `overlay.svg` (ground shade, label glows for
  Finder's black icon labels, lasso arrow, caption), then Buck bottom-left.
  It needs `rsvg-convert` + ImageMagick 7; `tiffutil` is macOS-only. The
  layout constants (660x400, icons at x=180/x=480, y=170) are duplicated in
  `bundle.macOS.dmg` in `tauri.conf.json`, so keep the two in sync.
  `scene.png` is an AI render (Z-Image Turbo via ComfyUI) made by
  `scripts/comfy-generate.py` from `scene.prompt.txt`; regenerating it needs a
  ComfyUI server with the specific model files, so **the committed
  `scene.png` is the source of truth** and `just dmg-background` only produces
  the same output from it onward. The `background.tiff` is the file
  `tauri.conf.json` actually ships, so a host without `tiffutil` writing only
  the PNGs would leave a stale DMG — re-render on macOS. Like the dmg itself,
  the result can only be verified with a real `just bundle` on a Mac.
- **git is shelled out**, not libgit2 — keeps deps small and matches the rest
  of corral's argv-vector `Command` style. `git.rs::git()` errors on nonzero
  exit; `git_diff()` tolerates exit 1.
- **PTY sessions:** drop the pty slave after spawn so the reader sees EOF on
  exit. Sessions keep a 256KB scrollback for terminal re-attach.
- **Agent-PTY output is coalesced, and the coalescing must stay byte-exact.**
  `session.rs::spawn_reader` batches `read()`s via `pump_coalesced`: bytes are
  appended to a `Vec` **in read order** and flushed as one `session-output`
  event on a short read, when a ~4 ms `poll(2)` deadline on the master fd
  passes with nothing more ready, or at a 256 KB batch ceiling. The invariant
  is *every byte read is emitted exactly once, in order, one contiguous slice
  per event* — batching only moves where events end, so a terminal escape
  sequence split across two reads is rejoined rather than corrupted, and one
  split across two flushes behaves exactly like today's split across two
  reads (xterm buffers partial sequences across `write()` calls). **Do not make
  the coalescer drop, truncate, or re-encode partial bytes** (e.g. capping by
  slicing the accumulator, or base64-ing a partial buffer) — that is the classic
  way coalescing "loses escape characters" and mangles the display. The
  `pump_coalesced` tests in `session.rs` assert the concatenation equals the
  input for split-escape, full-read, ceiling, mid-stream-error, and short-read
  cases; removing the trailing flush makes
  `an_escape_sequence_split_across_the_4k_buffer_stays_intact` and
  `batching_bounds_a_batch_at_the_ceiling_without_dropping_bytes` (plus
  `a_read_error_still_emits_the_accumulated_batch_and_reports_once`) fail,
  which is the intended regression guard. Counting signals: `fd_ready_within`
  treats `poll == -1` (EINTR) as "ready", never "drained" — otherwise a signal
  landing right after a full 4 KB read could make the flush-on-false path drop
  bytes already accumulated. Interactive output pays no added
  latency because a trickle that returns short reads flushes per read exactly as
  before — only back-to-back full 4 KB reads coalesce. `pty_process.rs`'s
  `stream_output` (Run/Setup logs) still does one chunk per read; it's the same
  family (DEV-12) but not covered here.

- **Every xterm `FitAddon` parent (the element passed to `term.open()`) must be
  `box-sizing: content-box`** — corral's `src/styles.css` provides
  `.xterm-fit` for exactly this, and all three terminals (the agent pane in
  `session.ts`, `RunPanel`, `ProvisionPanel`) carry it. `FitAddon` sizes the
  terminal from `getComputedStyle(parent).height`/`.width` (xterm.js#1283); for
  a `border-box` element those computed values *include* the element's padding,
  which FitAddon never subtracts. Tailwind preflight makes every element
  `border-box`, so a padded terminal container (the agent pane's `py-1.5
  px-2`, the logs' `p-1`) made FitAddon think it had more room than the content
  box really did — rounding the row/column count up by one whenever the size
  landed near a cell boundary, spilling the last row past the bottom edge (the
  tell was pi's bottom status line getting clipped). The rendered layout is
  unchanged under either box model (`h-full`/`min-h-full` normal-flow boxes
  with `content-box` still report the content box as their computed height).
  If a new terminal container uses padding and looks a row short/tall, add
  `.xterm-fit` — don't "fix" it by trimming padding.
- **Gate platform-specific workarounds on `target_os`, not just `dev`.**
  Now that macOS builds ship too, a bare `cfg(not(dev))` means "every release
  build on every OS." The localhost-plugin content-serving workaround is
  webkit2gtk-only, so it's `#[cfg(all(not(dev), target_os = "linux"))]` (and
  the Linux webview gets `WebviewUrl::External` while dev/macOS use the normal
  `WebviewUrl::App`). The sleep inhibitor (`systemd-inhibit` vs `caffeinate`)
  is likewise per-platform. The process-tree RSS walk is not: `process.rs`
  uses `sysinfo` on both OSes with no `cfg`, so unlike the other two it can't
  hide a macOS-only compile break (it carries its own Linux caveat, below).
  The `[patch.crates-io]` tauri/wry forks can't be target-gated
  (Cargo has no per-target `[patch]`), so they apply everywhere, but their
  fixes are Linux-only at runtime.
- **macOS has a custom title bar: a transparent, title-less native bar with
  the real traffic lights over the webview.** The window stays **titled with
  its decorations** (`should_decorate()` is `true` on macOS) and gets
  `.title_bar_style(Overlay)` + `.hidden_title(true)` (the window is built in
  Rust precisely so this stays `#[cfg(target_os = "macos")]`, since
  `tauri.conf.json` can't be platform-conditional). **Both pieces are
  load-bearing:** `NSWindow` only draws traffic lights for a *titled* window,
  so `decorations(false)` + Overlay yields a borderless window with no buttons
  at all (observed as styleMask 32780); and `hidden_title` is what keeps the
  window's name out of the bar — `Overlay` alone doesn't hide it. macOS is
  therefore a *third* chrome case, not just "decorated" or "close-only", and
  the three-way answer comes from **Rust**: `lib.rs::window_chrome_kind()`
  (`cfg!(target_os = "macos")`, else `should_decorate()`) exposed as the
  `window_chrome` command and read by
  `lib/window-chrome.ts::windowChromeKind()`. `bootstrap()` splits it into
  `needsCustomChrome` (close-only button) and `macosOverlayTitleBar`. An
  unanswered question is `null`, not a guessed kind — see below.
  - **Don't move that decision back into the webview.** It was `isDecorated()`
    plus a `matchMedia("(-webkit-touch-callout: none)")` Darwin probe, and
    this WebKit answers that feature as *unsupported* (`false`) — so the
    macOS build looked like a decoration-less tiling WM and drew
    `WindowControls`' X instead of any close affordance. `isDecorated()` alone
    can't tell the two undecorated cases apart, and every other in-page "am I
    on a Mac" check (`prefers-color-scheme` is a Retina check under WebKit's
    Darwin UA; UA sniffing is a guess) is no better. The platform is a
    compile-time fact in Rust. For the same reason a failed/unrecognised
    answer resolves to `null` (nothing extra rendered) rather than
    `"close-only"`: guessing wrong there puts the X back over the lights.
  - Adding it meant the usual three places (gone through): `generate_handler!`
    in `lib.rs`, `build.rs`'s `AppManifest::commands`, and
    `capabilities/default.json` — `check-command-registrations.sh` covers it.
  - The lights sit **in the sidebar toolbar row** (`Sidebar`'s
    `.sidebar-projects`, now with no "Projects" label, toolbar right-aligned).
    `body.has-macos-overlay` rules in `styles.css` make that row 48px so its
    `items-center` puts the buttons on the lights' line, and floor the sidebar
    at 280px via `max(280px, …)` in the grid — the lights span ~102px and the
    toolbar needs ~172px, so narrower panes clipped the rightmost buttons
    (the drag handle's own floor is 200px). It and the row height are measured
    on macOS 26, so re-measure if the OS moves the lights.
  - **`--macos-lights-width` has two consumers, and anything else that can sit
    under the top-left corner needs its own inset.** Today: `.main-head`
    (sidebar collapsed) and `.settings-header` (full-window Settings), both via
    `padding-left`. The sidebar's own row (`min-height: 48px`) is a *height*,
    not this width. A flow child of a padded box is pushed by it, so
    `SidebarToggle` (MainHead's first child) is cleared by the `.main-head`
    padding; the `ml-auto` on MainHead's changes-toggle wrapper is what keeps
    *that* button clear too.
  - **With the sidebar collapsed the lights sit over `MainHead`'s header
    instead**, so `styles.css` gives `.main-head` the same left inset — don't
    "simplify" that away. In the full-window Settings view the sidebar is
    hidden outright and `.settings-header` takes the inset itself.
  - The `--macos-lights-width` inset currently assumes the sidebar is *shown*:
    collapsing it does not reserve that width in the grid, and nothing
    re-pads the sidebar toggle in that row. Treat "lights over `MainHead`"
    as untested rather than handled.
  - The row keeps `data-tauri-drag-region`; drags started on the lights
    themselves are the OS's.
  - Verifying this needs a real `just bundle` dmg: a loose `just run` binary
    is not an `.app`, and `titleBarStyle` behavior can differ there. (The
    window loads from `tauri://localhost` on macOS either way — only Linux
    uses the localhost plugin — so the chrome must not depend on the URL
    origin.)
- **`sysinfo` lists Linux threads as processes, so don't sum `processes()`
  blindly.** Every `/proc/<tid>` becomes its own `Process` whose `parent()` is
  the *thread group leader* and whose `memory()` is the **whole process's**
  RSS (sysinfo's `get_proc_and_tasks` inserts one entry per thread). Two
  consequences for anything that walks the process table: summing every
  reachable pid counts a process once per thread it has, and `tasks()` holds
  only a leader's *threads* (never its child processes), so it is not a
  substitute for following `parent`. `corral_core::process` walks `parent`
  links — which reaches both real children and the leader's threads — but
  sums only entries whose `thread_kind()` is `None`, so each process counts
  once for its leader's RSS. macOS/Windows have no per-thread entries, so the
  same code is correct there. Don't "simplify" it to an unfiltered sum: on
  Linux that still passes a naive `> 0` test while inflating the total by
  (thread count × RSS).
- **A GUI-launched corral doesn't inherit the user's shell environment.**
  macOS apps started from Finder/Dock/`open` get launchd's minimal env, not
  `~/.zprofile`/`~/.zshrc` — so `PATH` has no Homebrew/pnpm/nvm entries and
  exported vars (`ANTHROPIC_API_KEY`, …) are missing, which is what made Run
  commands fail on a fresh Mac install. `corral_core::shell_env` runs the
  login+interactive shell once at startup (`login_shell()` reads the passwd
  entry like Terminal.app, `-l -i -c`, `env -0` with a newline fallback for
  macOS < 13) and merges the result into corral's own process environment
  *before* the Tauri builder starts any threads — `std::env::set_var` is
  unsafe in edition 2024, so that ordering is load-bearing. Existing vars win
  (so `CORRAL_CONFIG_DIR` from `just run-dev` survives); `PATH` is the one
  exception, taking the shell's value with app-only entries appended. Don't
  swap this for `fix-path-env`'s `fix_all_vars()`, which overwrites
  `CORRAL_CONFIG_DIR` and friends. Only wired up on macOS; Linux `.desktop`
  launches have the same gap and could enable the same call.
- **The `corral` CLI ships as a Tauri sidecar, and hooks reference it by
  absolute path.** `tauri-build` resolves `bundle.externalBin` **while
  compiling** and errors out when the file is missing, so staging has to happen
  before the compile: `build.beforeBuildCommand` runs
  `scripts/stage-cli-sidecar.sh`, which builds
  `src-tauri/binaries/corral-<target-triple>` (lipo'd to
  `corral-universal-apple-darwin` for a universal build), and the bundler copies
  it to `Contents/MacOS/corral` in the `.app` (and signs it with the app) and to
  `/usr/bin/corral` in the Linux packages.
  - **`externalBin` lives in `src-tauri/bundle.conf.json`, not the base
    `tauri.conf.json`**, and only the bundling commands merge it in with
    `--config` (`just bundle`, `just universal`, `just bundle-check`, and
    `pnpm tauri build --config …` in the release workflow). The default config
    asks for no sidecar, so `cargo check` / `cargo test` / `just run` /
    `pnpm tauri dev` work in a fresh checkout with nothing staged — the old
    arrangement (sidecar in the base config, emptied again through
    `TAURI_CONFIG` per recipe) made the *normal* case the special case, and an
    override leaking into a bundling recipe silently shipped packages with no
    CLI.
  - The price of that split is that a bundling command which forgets `--config`
    would succeed with no CLI inside, so `build.beforeBundleCommand` runs
    `scripts/check-bundle-cli.sh`: it reads the effective config Tauri exports
    as `TAURI_CONFIG`, and fails the build if `bundle.externalBin` is unset or
    the file `tauri-build` validated isn't on disk and runnable. Parsing uses
    `node` (already required by `pnpm build`), not `jq`.
    - The staged name is `<target triple>`, from `TAURI_ENV_TARGET_TRIPLE`, not
      the host, and every `cargo build` here passes `--target`, so the binary
      lives under `target/<triple>/<profile>/` (release *and* debug). Getting
      that path wrong is invisible in a release host build and only fails in
      `just bundle-check`; if a sidecar "goes missing", check that path before
      blaming `CARGO_TARGET_DIR`.
    - The guard decides "can this run here?" by *trying* it and, on `bash`'s
      126 ("cannot execute binary file"), checking the file's arch with
      `lipo -archs` / `file`. It must not skip on `target != host`: that
      comparison would also skip in a cross build (where the wrong-arch case is
      actually reachable). `stage-cli-sidecar.sh` parses `TAURI_CONFIG` as JSON
      to tell `tauri dev` from `tauri build --debug`, not a `grep` for
      `externalBin` (an unrelated string or an empty list would fool it).
  - Afterwards, `scripts/verify-bundled-cli.sh <bundle-dir>` extracts each
    package (`.app`, `.deb`, `.rpm`, `.AppImage`) and runs the packaged
    `corral`. `just bundle` / `just universal` / `just bundle-check` run it, and
    so does the release workflow (`--require-all`). Everything that doesn't
    bundle (`just check` / `just lint` / `just test` / `cargo build`) needs no
    `--config` and no sidecar at all; `just build` / `just build-release`
    still compile the CLI into the same profile dir so
    `bin::corral_cli_path` finds it as a sibling of a dev `corral-app`, and
    `stage-cli-sidecar.sh` exits immediately under `pnpm tauri dev`
    (`TAURI_ENV_DEBUG=true` with no sidecar in `TAURI_CONFIG`) so a dev run
    can't overwrite that debug `corral` with a release one. `just bundle-check`
    is the CI step that exercises the whole chain (debug profile, `.deb` or
    `.app` only, then verifies the packaged copy); `tauri build --debug` is
    itself a real bundle, which is how it gets past the dev bail-out.
  - Never work around a missing sidecar by writing a stub into
    `src-tauri/binaries/`: `tauri-build` would copy it next to a dev
    `corral-app`, where the sibling rule prefers it over a real CLI
    and every `corral` call exits 127 — and the bundler packages whatever is
    staged there. Do **not** switch this to `bundle.macos.files`: Tauri copies
    those under `Contents/` but does not add
    them to its signing list, so a nested Mach-O stays unsigned and breaks
    notarization/`codesign --verify`. `bin::corral_cli_path()` resolves the
    executable as a sibling of `current_exe` (dev `target/debug/corral`, bundled
    `Contents/MacOS/corral`, `/usr/bin/corral`), falling back to `$PATH`;
    `start_session` bakes that absolute path into Claude hook commands (the hook
    shell on macOS never has the bundle dir on `PATH`) — but only while Claude is
    the harness; switching to OpenCode/Pi removes them again
    (`hooks::HookCli::Remove`) — and prepends its directory
    to the agent PTY's `PATH` so `corral rename/list/done/awake` work, plus
    exports the same absolute path as `CORRAL_CLI`, which the onboarding prompt
    (`onboarding::system_prompt`, fed `corral_cli_path()` by `start_session` and
    `corral new`) names for every harness, on new sessions and resumed ones
    alike. The prompt spells the path out because a bare `corral` is only
    guaranteed by the PATH prepend, and an agent's shell can rebuild `PATH`
    while sourcing its rc files — especially on macOS, where the CLI lives
    inside the bundle (`Corral.app/Contents/MacOS/corral`) rather than in a
    system directory.
    **Sessions also get `CORRAL_CONFIG_DIR`/`CORRAL_DATA_DIR` from the app's own
    resolved roots** (`start_session`), because `$CORRAL_CLI` is only half the
    answer: the CLI writes to those dirs, and a `pnpm tauri dev` instance has
    neither in its own environment, so its agents' `corral review`/`rename`
    fell back to the *default* dirs — i.e. the live app's — silently. Exporting
    the roots makes every launch mode (dev, `just run`, bundled) write to the
    profile the app is actually using. And because `pnpm tauri dev` never built
    the CLI (only `just build`/`just bundle` do), `beforeDevCommand` is now
  `scripts/dev-frontend.sh`, which builds `corral` beside `corral-app` before
  starting Vite — otherwise the sibling is a stale binary or, with none, the
  installed `/Applications/Corral.app` CLI.
  `bin::hook_cli_path()` returns `None` inside an AppImage, whose mount path
  changes every launch, and `merge_hooks` replaces a stale managed entry rather
  than accumulating another.
  - **The macOS CLI link (`/usr/local/bin/corral` -> `Corral.app/Contents/
    MacOS/corral`) is a Settings action, not bundle or launch-time behavior.**
    A DMG is read-only and `/usr/local/bin` belongs to the user's machine (and
    on a fresh Mac without Homebrew is root-owned), so `corral_core::
    cli_install` only ever touches it when the user clicks **Settings > Editor
    & Terminal > Command-line tool > Install CLI** (`install_cli_link`); the
    status command is read-only. The target comes from `bin::bundled_cli()`
    (sibling of `current_exe` only, **no `$PATH` fallback** — linking a
    checkout's `corral` into `/usr/local/bin` would point the user's shell at
    some other tree, and an unbundled build with no sibling reports no target
    instead). A symlink at the path is replaced atomically (temp name beside
    it, then `rename`; the swap is on one filesystem); a **regular file** there
    is `Foreign` and is never overwritten — the row says so and offers a
    copyable removal command from `CliLinkStatus.foreign_rm_command` (`sudo
    rm`, or `sudo rm -r` for a directory, quoted backend-side by
    `ForeignKind::rm_command`; `can_install` stays false over any `Foreign`
    entry). Nothing ever replaces an existing entry by plain `rename(2)`:
    a `Stale` destination is swapped with `renamex_np(RENAME_EXCHANGE)` (a
    non-symlink that raced in is swapped back into place and reported), a
    `Missing` destination is filled with `renamex_np(RENAME_EXCL)` (EEXIST
    if anything appeared; a concurrent install's own link counts as
    success, anything else is left alone). When `/usr/local/bin`
    doesn't exist or isn't writable the row copies the `sudo mkdir -p
    /usr/local/bin && sudo ln -sf` command (`cli_install::sudo_command_for`, which quotes
    paths with spaces/apostrophes) rather than trying to escalate. The row
    only mounts on macOS: `platform_defaults.cli_link_supported` is the
    compile-time `cfg!(target_os = "macos")` the frontend reads, so a Linux
    `.deb`/`.rpm` (which already ships `/usr/bin/corral`) never flashes "Not
    on PATH". `classify_link` reports `Linked` only when the link actually
    **resolves** to the target's canonical path: a symlinked spelling like
    `/tmp` vs `/private/tmp` doesn't read as stale, but a dangling link (the
    app moved and a new copy landed at the same path) does — otherwise the
    row would show a green chip over a broken link and `install_in` would
    short-circuit without repairing it. `bundled_cli()` answers only inside
    a `.app` bundle (`Contents/MacOS/corral`): `just run`/`just build` compile
    a `corral` beside `target/debug/corral-app`, and that debug binary must
    not be linked into `/usr/local/bin`.
  **The staging script must stay bash-3.2-safe**, because on a Mac it runs
  under `/bin/bash` 3.2 (Apple's last GPLv2 build) even though the shebang says
  `env bash` and `just`/`fish` may hand it 5.x: under `set -u`, 3.2 aborts on
  `"${empty_array[@]}"` with `<name>[@]: unbound variable` where bash 4.4+
  expands it to nothing, so `locked=(); locked=(--locked)` made every macOS
  `just bundle` die at the sidecar step (`line 39: locked[@]: unbound
  variable`) — after a full release compile, so it was slow to hit and slow to
  diagnose. Keep optional args in plain strings and word-split deliberately (see
  `run_cargo`), never in possibly-empty arrays; same for any script a macOS
  build hook runs. Nothing in CI catches this — there's no macOS job — so it
  only shows up in the manual `.dmg` build. Don't use `resource_dir()`/
  `Contents/Resources` for this — sidecars live in `Contents/MacOS`.
- **`just bundle` builds the CLI itself.** The freedesktop packages used to
  need a separate `cargo build -p corral-cli` before `pnpm tauri build`
  (`bundle.linux.*.files` pointed at `target/release/corral`). The
  before-build hook stages the sidecar for the actual target triple (every
  slice triple too, for a universal build), so a universal build gets
  `corral-universal-apple-darwin` automatically. Keep
  `just build`'s CLI build: a dev `just run` needs `target/debug/corral`.
- **Bundled builds need webkit2gtk workarounds on this system (CachyOS
  rolling release, `webkit2gtk-4.1 2.52.x`).** Two separate upstream bugs,
  both worked around, both required to get past a blank white
  "Operation was cancelled" window in non-dev builds:
  1. **IPC `Origin` header bug:** webkit2gtk sends a missing/unparseable
     `Origin` header (literal `"null"`) on Tauri's internal `ipc://` fetch,
     which Tauri's `crates/tauri/src/ipc/protocol.rs` hard-rejects — so
     *every* `invoke()` 500s. Fixed via a one-line patch to a vendored fork
     of `tauri` in a local fork (`nnthnn/tauri-patched`, tag `tauri-v2.11.4`,
     branch `corral-origin-patch`), wired in via `[patch.crates-io]` in the
     workspace `Cargo.toml`. The patch falls back to the app's local protocol
     URL when Origin is missing/unparseable, instead of rejecting the
     request — safe here because corral never loads remote content.
  2. **Custom-protocol navigation bug:** separately, top-level page loads
     through Tauri's default `tauri://localhost` custom-protocol content
     serving never complete on this webkit2gtk (window stays stuck on
     `about:blank`) — real HTTP navigation works fine though (confirmed via
     the Vite dev server). Worked around by serving the bundled
     frontend over `tauri-plugin-localhost` (a real
     `http://127.0.0.1:<port>` origin) instead of the custom protocol, for
     Linux non-dev builds only — see `localhost_port()` and the
     `#[cfg(target_os = "linux")]` `with_localhost_plugin` in `lib.rs` (the
     non-Linux stub attaches nothing), and the `WebviewUrl::External`
     selection in the window builder.
  - Serving over `http://127.0.0.1` makes the window a "remote" origin for
    Tauri's ACL. `capabilities/default.json` covers both the local
    (custom-protocol/dev) and remote (localhost-plugin) cases with one file,
    via a `"remote": {"urls": ["http://127.0.0.1:*"]}` wildcard — no runtime
    capability code needed in `lib.rs`. The host is spelled `127.0.0.1`, not
    `localhost`, on purpose: this system binds `localhost` to IPv6 `[::1]`
    only, so the plugin and the ACL URL must agree on the IPv4 literal.
  - Adding an `AppManifest` in `build.rs` (needed to auto-generate
    `allow-<command>` permissions for corral's own `#[tauri::command]`s, since
    remote origins never get the implicit local-window command allowlist)
    has a global side effect: it makes Tauri enforce ACL strictly for *all*
    windows, including local/dev ones, which previously bypassed ACL entirely
    when the app had no manifest at all. So `capabilities/default.json` needs
    the same `allow-*` permissions too, even though dev windows are local.
    **When adding a new `#[tauri::command]`, update three places:**
    `generate_handler![...]` in `lib.rs`, the `commands` list in `build.rs`,
    and `allow-<command>` in `capabilities/default.json` — otherwise it fails
    with "not allowed. Plugin not found" in *both* dev and bundled builds.
    Each command also gets its own Rust file under `commands/` and a `mod`
    line in `commands/mod.rs`, which are easy to forget and fail a different
    way (path error). `scripts/check-command-registrations.sh`
    (`just command-registrations`, part of `just lint`) enforces the
    cross-file check, which Tauri itself never does; it names every missing
    registration and the file it belongs in.
  - `devtools` Cargo feature is kept on permanently (not just for this
    debugging session) since bundled-build issues need Inspect Element to
    diagnose, and `right-click → Inspect` requires it compiled in ahead of time.
  - If this system's webkit2gtk ever ships a fix and things break again from
    the workarounds themselves, the first thing to try is reverting to the
    plain custom-protocol setup and seeing if the original bugs still
    reproduce.
- **Every keystroke in the terminal felt slow — Tauri's Linux IPC transport,
  not rendering.** Tauri always tries the `ipc://` custom-protocol fetch first
  on Linux and only falls back to the faster `postMessage` transport if that
  fetch throws — which it never does on modern webkit2gtk, so Linux never got
  the fast path. The custom-protocol fetch simulates a full HTTP request
  through WebKit's network stack on *every* `invoke()` call, adding 10-150ms
  of latency even for a few bytes of payload (measured on xterm.js keystroke
  writes to `write_session`; the same Tauri+xterm.js stack has no such lag on
  macOS). Before finding this, ruled out: xterm.js's default DOM renderer
  (added the GPU-accelerated `@xterm/addon-webgl` — no improvement, so
  rendering wasn't the bottleneck) and `app.emit()`'s output-side latency
  (instrumented, confirmed consistently <2ms). Fixed with another one-line
  patch to the same vendored `tauri-patched` fork —
  `crates/tauri/scripts/ipc-protocol.js`, forcing
  `canUseCustomProtocol = false` unconditionally on Linux instead of only on
  fetch failure. Cut `write_session` round-trip from 10-150ms to ~0-16ms in
  testing. If diagnosing similar lag again: instrument with
  `performance.now()` around the `invoke()` promise *and* around the next
  matching output event, to tell IPC latency apart from child-process/render
  latency before assuming it's rendering.
  - **Side effect of that patch:** once Linux always uses `postMessage`, IPC
    requests stopped carrying an HTTP `Origin` header at all — instead, wry's
    `attach_ipc_handler` (`webkitgtk/mod.rs`) stamps each request with
    `WebView::uri()` read at message-received time. webkit2gtk can still
    report `about:blank` for a short window after the real page's DOM has
    already loaded (a timing inconsistency between the DOM-ready signal and
    the URI property), so early `invoke()` calls — e.g. `initNotifications()`/
    `loadAll()` on `DOMContentLoaded` in `main.ts` — got ACL-rejected as
    coming from an unrecognized `about:blank` origin, in *both* dev and
    bundled builds. Fixed with a matching one-line patch to a second vendored
    fork, `nnthnn/wry-patched` (tag `wry-v0.55.1`, branch
    `corral-origin-patch`, wired in via the same `[patch.crates-io]` block):
    fall back to the webview's originally-configured target URL
    (`WebViewAttributes::url`, captured before the message handler closure)
    whenever `uri()` reports `about:blank`.
- **Release-only blank terminal when the agent is opencode (Claude works).**
  Vite's *esbuild* minifier used to mangle `@xterm/xterm` 6.0.0's ESM build: its
  `requestMode` enum init (`let r; (V => (V[...] = ...))(r ||= {})`)
  constant-folds into `(void 0 || (i = {}))`, dropping the `let r;`
  declaration. In a minified build that threw `ReferenceError: Can't find
  variable: i` on the first `term.write()` containing a DECRQM mode query
  (`CSI ? Ps $ p`) — the terminal stayed blank. Claude never sends DECRQM, so
  it worked in both dev and release; opencode's attach TUI does, so it broke in
  release only (dev is unminified). The old fix aliased `@xterm/xterm` to its
  CJS build (`lib/xterm.js`), which was also a bigger, webpack-bundled artifact
  (~150 kB larger in the minified chunk). **No longer needed under Vite 8's
  Rolldown/Oxc pipeline**, which preserves the `let n;` declaration (`xterm`'s
  CJS alias was removed in favor of the smaller ESM build). If the minifier
  ever changes again, verify by checking the minified `dist/assets/xterm-*.js`
  for `void 0||(x={})` (or that `requestMode(e,t){let n;(e=>…)(n||={});` is
  intact); re-introducing the CJS alias is the fallback if it regresses.

## Frontend conventions

- **Tooltips go through `src/components/Tooltip.tsx`, never a native `title=` on
  a control.** WebKit's native `title` waits ~1s, can't be themed, and renders
  in the OS tooltip layer (often behind the window on this system). `Tooltip`
  renders its trigger inside a wrapper `<span>` that carries the hover/focus
  handlers (so a disabled `<button>`, which swallows pointer events, still gets
  its tooltip, and a button flipping enabled <-> disabled doesn't remount), and
  shows a themed label after a 250ms hover delay, positioned by
  `@floating-ui/react` so it flips/shifts to stay on-screen and rendered in a
  portal so `overflow:hidden` ancestors don't clip it. It also opens on
  keyboard focus and closes on Escape. `label` can be a `ReactNode` and is
  reactive — a tooltip whose text changes (e.g. Hide/Show) updates without
  remounting. Pass `label={null}` to disable (the trigger renders bare).
  - Icon-only buttons still get an `aria-label` (or visible text) for their
    accessible name; tests query them by `getByRole("button", { name })`, not by
    `title`. `title=` is still fine on non-interactive text (truncated paths,
    status spans) where it's purely descriptive.
- **Open a dialog or a panel with `{open ? <Thing /> : null}` — never by
  leaving it mounted and gating on `open` inside it.** A component that stays
  mounted while "closed" keeps every field, query, selection and error it was
  last showing in its own state, and nothing resets them unless someone
  remembered to write a reset. Settings did exactly this: an edit abandoned
  with Cancel reappeared on the next open, which reads as a silent save
  (`SettingsPanel` now keys the form per open to force the remount). Mounting
  on open also means the component reads fresh store data on its first render
  instead of whatever it captured the first time it was shown.
  - **Exceptions are fine when the component's own identity has to survive
    being closed, and each one should say why in a comment.** Mounting per open
    throws away the component's whole state — including things that aren't a
    draft: a native `<dialog>` open/modal transition, a scroll position a
    short-lived reopen should restore, or state that has to react to a store
    change *while* the thing is closed. What still gates internally today:
    `CommandPalette` (reruns its own reset per open), `LinearIssueDialog` (its
    render-phase reset also copes with a key being added while it's open), and
    the native-`<dialog>` modals shown through `useDialogRef` (*Delete*,
    *Rename*, *RemoveProject*, *ProjectSettings*, *NewProject*) — those are
    uncontrolled DOM, where the browser owns the open/modal transition.
    `SettingsPanel` is the one that stays mounted for layout and leaves the
    rest to `{settingsOpen && <SettingsForm key={openCount} />}`: the wrapper
    owns the pane, the per-open `key` discards the draft, the same guarantee a
    per-open mount gives. Don't add another internal gate without a stated
    reason.
  - A panel wrapper may stay mounted to own layout and `hidden`; the rule
    applies to its contents.
- **The Run/Setup log viewers are laid out at the content's natural width
  and pan natively; the agent terminal is the one fitted to its pane.**
  xterm *wraps* at its column count, and `fit.fit()` pins the agent PTY's
  `$COLUMNS` to the pane — right for an interactive terminal, but for a log
  it breaks long lines mid-URL and re-flows them whenever the pane resizes.
  `NaturalLog` (`src/lib/log-scroll.ts`) instead sizes the xterm box to the
  longest line in columns (`longestLineColumns` in `src/lib/log-text.ts`),
  floored at the pane's own width, and lets the outer `.log-scroll` element
  pan with native `overflow-x` (trackpad swipe, Shift+wheel, scrollbar). The
  PTY's `$COLUMNS` is whatever `NaturalLog` reports to `resize_run` /
  `resize_provision` — the natural width, not the pane's — and xterm's own
  viewport keeps handling vertical scrollback. The panels' ResizeObserver
  watches the *scroller* (the pane's box), not the terminal box: the layout
  changes the box's width itself, so observing it would feed its own reflow
  back as a pane resize. `NaturalLog.apply()` is idempotent and dedupes the
  `onResize` call, so calling it after every write, font change and resize
  is cheap. `.log-scroll` must set `overflow-y: hidden` — `overflow-x: auto`
  makes `overflow-y` compute to `auto`, and the box's padding otherwise adds
  a second, competing vertical scrollbar.
- **Always use `clsx` for `className`, never string concatenation.** Enforced
  by a Biome GritQL plugin (`biome-plugins/no-classname-concat.grit`) that
  flags `className={... + ...}`.
- **Biome supports custom lint rules via GritQL plugins** (`.grit` files,
  wired in via `biome.json`'s `"plugins"` array). Used for two project-specific
  rules: no string-concat `className` (above), and no gating
  `sendNotification()` behind `isPermissionGranted()` (see the notification
  gotcha above) — `biome-plugins/no-gated-notification.grit`.
- **Rust/TS invariants that clippy and Biome can't express are ast-grep rules**
  in `rules/`, configured by `sgconfig.yml`, run by `just conventions` /
  `conventions-test` / `conventions-check` and folded into `just lint`. Each
  rule encodes one gotcha above (no credential fields outside `secret`'s
  store, no credential field back in `Settings`, `xterm-fit` needs
  `content-box`) and
  each guards a failure that is silent — the build is green and the bug is
  platform- or layout-specific.
  Two anti-vacuity checks matter as much as the rules: `conventions-test`
  asserts ast-grep reports *exactly* the `// BAD` lines in
  `rules/__fixtures__/` (no more, no fewer, scanned with that fixture's own
  rule), and `conventions-check` asserts each rule's `SG-COVERS` anchor still
  exists in the tree — because ast-grep exits 0 both for "clean" and for
  "matched nothing", so a rule that drifted off the code looks identical to a
  passing one. `rules/README.md` has the exit-code table and the
  rule-language quirks each rule was shaped by. All three skip cleanly (not
  fail) when ast-grep is missing, since CI doesn't install it — a contributor
  without it loses the automation, not the rule.
- **Biome auto-enables React-specific lint rules** (`useExhaustiveDependencies`,
  `useHookAtTopLevel`, `noArrayIndexKey`) because it detects `react`/`react-dom`
  in `package.json` — no config needed, don't re-enable manually.
- **Component styling: colocate single-owner styles, keep shared ones global.**
  Classes used by only one component go in a sibling `Component.module.css`;
  classes shared across components (`.btn`, `.status-chip`, `.tab`, etc.) stay
  in `src/styles.css` as the app's small in-house design system. A CSS module
  needs `@reference "../styles.css";` at the top to use `@apply`/theme tokens,
  and `:global(.foo)` to reference classes that stayed in the global sheet.
  Requires `"css": { "parser": { "cssModules": true } }` in `biome.json`
  (otherwise Biome flags `:global()` as an unknown pseudo-class) and
  `src/vite-env.d.ts` with `/// <reference types="vite/client" />` (needed
  for TS to recognize `*.module.css` imports — wasn't present until the first
  CSS module was added).
- **Testing CSS Modules classes:** Vitest doesn't hash-process CSS Modules by
  default (`css.modules` off) — it returns a proxy, not the real scoped name.
  Import the same `*.module.css` in the test and assert against
  `styles.xxx`, never a hardcoded class-name string.
- **Agent skills live in `.agents/skills/<name>/SKILL.md`.** They're **tracked
  in the repo**, not generated and not a tool cache — so they reach every
  worktree and survive a fresh clone. Unlike `.claude`, which is a *symlink*
  back to the main repo's copy (see Conventions) and so is shared rather than
  versioned, `.agents/` is real files in this repo: editing one here changes
  it for everyone, so treat a change to a skill like a change to this file.
  Today there is one, `add-setting`, which walks a setting through its six
  stops (Rust `Settings` struct → TS type → store default → form row → tests →
  `just run` and look). Name it here when you add another.
  - **A skill is a checklist, not a second spec.** Where a skill and this file
    (or `rules/`) say the same thing, those stay authoritative — they're
    enforced by `just ci`, a skill is not. `add-setting` deliberately restates
    the path because it's the step people skip, not because it's a competing
    source of truth; if the two drift, fix the file/rule and point the skill
    at it.
  - Skills are written for an agent to read cold, so they can be long and
    procedural in a way this file shouldn't be. Keep project facts that
    matter to *humans* (invariants, gotchas, why) here instead of only there.

## Environment

- Tauri **v2**; needs `webkit2gtk-4.1` + `libsoup-3.0` on Linux (present). Corral
  is developed on two machines: a **Linux** one (Hyprland/Wayland + mako) and a
  **macOS** one (Apple Silicon). Two consequences for reading this file:
  platform notes apply only on the platform they name — macOS-only gotchas
  (notifications, icons, shell env, title bar) can only be tested on a Mac, and
  Linux-only ones (the webkit2gtk workarounds, tiling-WM chrome, Hyprland's
  `hyprctl`) only there and in CI — and a "works here, broken there" report is
  normal, not a contradiction. The global `~/.claude/CLAUDE.md` says XFCE; that
  is stale for the Linux machine.
- Package manager: **pnpm**. Shell: **fish** (macOS) / bash scripts elsewhere.
- **Rust compiles are cached across worktrees via `sccache`,** wired in at
  `~/.cargo/config.toml` (`rustc-wrapper = "sccache"`) — global/user-level, not
  repo-tracked, since it applies to every `cargo` invocation on this machine
  regardless of which worktree runs it, and a repo-tracked config would break
  builds on any checkout without sccache installed. Each worktree still has
  its own `target/` (so builds stay independently parallel — no shared
  target-dir lock serializing simultaneous builds across sessions), but
  identical compiler invocations (mainly shared deps like `tauri`/`wry`) hit
  sccache's cache instead of recompiling. Verified: full `cargo clean` +
  `cargo check -p corral-core` dropped from 23.6s cold to 8.1s with a fresh
  cache (50% hit rate). Check `sccache --show-stats` to confirm it's active;
  if a new machine/worktree seems to skip caching, install sccache first
  (`paru -S sccache`).
- **Day-to-day build: use `just build`/`just run`, not `pnpm tauri build`.**
  `pnpm tauri build` (`just bundle`) is the full release bundler —
  `.deb`/`.rpm`/`.AppImage` on Linux, `.app`/`.dmg` on macOS — and slow.
  `just build` compiles the
  frontend once then does a real (non-cfg(dev)) debug `cargo build` without
  the bundler; `just check` is fastest when you just need compile signal, no
  binary. For a frontend-only change, `just frontend-check` is the quickest
  loop and `just ci` is still the gate — don't hand-assemble a subset out of
  `cargo …` / `pnpm exec …`.
- **Focusing a specific window (e.g. to screenshot one of several running
  corral instances) needs Hyprland's new Lua dispatch API** — a Linux-machine
  recipe: all `hyprctl dispatch` calls there must use it, not the legacy
  string syntax:
  `hyprctl dispatch 'hl.dsp.focus({ window = "address:0x..." })'`. Get the
  address from `hyprctl clients -j`. Multiple corral windows/instances can be
  running at once (e.g. across worktrees) — always focus the intended one
  before screenshotting or sending synthetic input, and be aware that
  focusing a window steals focus from whatever the user is currently looking
  at, which can interrupt them mid-conversation if they're driving a Claude
  Code session from another corral window. Check before doing this if it
  might be disruptive.
  - **Focus and capture must be one shell command, not two tool calls.**
    Hyprland (dwindle layout, no panning plugin) can reflow/reposition
    windows as a side effect of a focus dispatch — a window that reports
    off-screen coordinates (e.g. `at: [1917, 37]` on a 1920px-wide monitor,
    almost entirely clipped) can snap back on-screen the moment it's
    focused. If `hyprctl dispatch` and `grim -g ...`/`hyprctl clients -j`
    run as separate tool calls, anything between them (another tool call,
    a pause) risks capturing stale geometry or an unfocused/blank window.
    Chain them in a single `Bash` call: `hyprctl dispatch 'hl.dsp.focus(...)'
    && grim -g "$(hyprctl clients -j | jq -r '...')" out.png` (re-query
    geometry *after* focusing, in the same command) — never split
    focus-then-screenshot across turns.

- **A locally built AppImage from `just bundle` is unstripped (~115 MB, not
  ~35 MB).** `just bundle` sets `NO_STRIP=1` on Linux because tauri's bundled
  linuxdeploy ships binutils 2.35 and faults on modern glibc's `.relr.dyn`
  sections, which drops the AppImage entirely. Release AppImages come from
  `ubuntu-latest` (older libraries, stripping works) and are not affected. If a
  local AppImage is ever attached to a release by hand, know it's the large one.

## Working agreements

- **Commit only when asked.** Only the Corral `Co-Authored-By` trailer is
  allowed — never any other co-author:
  `Co-Authored-By: Corral <noreply@getcorral.app>` (the one value in
  `corral_core::onboarding::CO_AUTHOR_TRAILER`, emitted by the onboarding
  prompt and shown in Settings).
- One feature per branch: `feat/<name>`; fast-forward merge into `main`; delete
  the merged branch. Small housekeeping can go straight to `main`.
- **Verify before declaring done, with the recipe that matches the work** —
  never a hand-picked `cargo check` + `pnpm build` pair, which is weaker than
  what CI gates on:
  - any change touching Rust or spanning both sides: `just ci` (the whole CI
    loop: `fmt-check` + `lint` + `check` + `frontend` + `test`).
  - frontend-only change: `just frontend-check` (biome, tsc/vite, vitest).
  - anything that touches the sidecar, bundling, or `tauri.conf.json` /
    `bundle.conf.json`: also `just bundle-check` for the bundled/`--config`
    path (the slowest check; CI runs it as its own job).
  Don't narrow this to "the files I changed" — a recipe runs what it runs, and
  the full `just ci` is what a green CI means.
- **The user tests and visually inspects UI-touching work themselves before
  it merges or goes to a PR** — don't offer/execute a merge or PR for such
  work until they've had a chance to click around a running instance first.
  When work is ready, run a dev instance (`just run`, backgrounded via the
  agent's own Bash tool) so they can test it, and wait for their go-ahead
  before offering the finishing-a-development-branch options. Automated
  tests passing isn't a substitute for this.
- GitHub remote: `github.com/nnthnn/corral`, with CI (`.github/workflows/ci.yml`)
  on push to `main` and on PRs. Locally the whole gate is `just ci` (plus
  `just bundle-check` for the bundle job); CI runs those commands as three
  parallel jobs (`frontend`, `rust`, `bundle`) instead of one sequential run,
  because one job made CI pay the *sum* of the sides. `frontend` runs
  `just frontend-lint` (the two biome recipes `fmt-check`/`lint` also call),
  `just frontend` and `pnpm test`; `rust` runs
  `cargo fmt --all -- --check`, `cargo clippy … -D warnings` and
  `cargo test --workspace` — it deliberately drops the `cargo check` that
  clippy already covers (a second webkit2gtk apt install is cheaper than
  serializing everything behind one) and the ast-grep convention checks
  (`just conventions*`, `command-registrations`), which skip cleanly when
  ast-grep isn't installed — so a green CI does not mean they ran, and
  `just ci` locally is their only gate; `bundle` runs `just bundle-check`.
  The checks are named `ci / frontend`, `ci / rust`, `ci / bundle` — required
  status checks in branch protection must list those (or delete the old
  `ci / ci` rule to require every check).

## Status

Bugs, ideas, and follow-up work go in Linear (Dev team → "Corral" project),
not in a repo file. As of the latest work, implemented:

- **Bulk worktree delete serializes in the backend, not the UI.**
  `remove_worktree` fires once per confirm while the delete dialog stays open
  on the next row, so a bulk delete used to run N removals at once. Removals
  now queue on one advisory, inter-process lock
  (`commands/worktree_lock.rs`, held on `<data_root>/worktree-lifecycle.lock`
  — the same `flock` the JSON stores use, so the CLI and a second window are
  included), and create/rename take it too. Only the git/fs half runs under
  it: `worktree::Removal::mutate` (alias drop, `git worktree remove`, local
  `branch -d`). `Removal::finish` (the remote-branch push, opencode's session
  sweep, the state stores) runs unlocked, so the queue drains at disk/ref
  speed rather than network speed; a failed `mutate` calls `Removal::abort`,
  restoring the slug alias so the row comes back reachable. Don't "fix" the
  lock by holding it across `finish` or `git fetch`: that would make every
  removal wait on a slow remote, which is the thing this exists to avoid.
- **Worktree management** (GUI + CLI): create / rename / remove, per-project
  provisioning rules (files to copy, one-shot setup command run via the
  Provision panel/tab), and a git/file-system watcher so external changes
  (e.g. a `corral rename` run from inside an agent's own PTY) show up live,
  with bulk deletes queued in the backend (see the item above).
- **Project creation** (GUI + CLI): "New project" creates a folder, `git init`s
  it with one empty commit, registers it, and opens its first worktree — so the
  agent does all the scaffolding in a normal branch/worktree and every git
  feature (diff, merge, PR) works from the first session. `Add project` also
  accepts an empty folder and initializes it the same way. An optional
  "what are you building?" brief is pasted (not submitted) into the first
  agent's input.
- **Agent sessions**: a harness CLI in a PTY per worktree — Claude Code,
  OpenCode (v2 current, v1 legacy), or Pi, chosen via the harness setting —
  streamed to an embedded xterm.js terminal (GPU-rendered via
  `@xterm/addon-webgl`, `Ctrl/Cmd +/-/0` font zoom, scrollback re-attach),
  auto-`--resume` of the last session id (tagged per harness), real
  waiting-vs-working status (Claude Code hooks; OpenCode's SSE stream via
  `opencode_events.rs`; Pi's bundled extension via `pi.rs`) instead of PTY
  output guessing, and an idle-timeout auto-stop.
- **OpenCode browser tools (embedded)**: each OpenCode v2 session gets an
  `experimental.browser` attachment (`browser_host.rs`), on by default and
  gated by the `browser_enabled` setting (off = no threads, no SSE
  subscription, tools unavailable). The browser itself is a corral-owned
  WebKit window (`browser_window.rs`) with a tab strip + address bar and one
  child page webview per OpenCode tab; tab titles are refreshed by the chrome
  page polling `browser_refresh_titles`. The injected `browser_agent.js`
  provides snapshots/refs, click/fill/select/check/press/scroll, `evaluate`,
  screenshots (WebKit snapshot, bounded full-page height), console capture,
  fetch/XHR network metadata/bodies, and auto-answered JS dialogs. The host is
  torn down by every session-lifecycle path (`kill_session_best_effort`,
  `close_session`, the stale-session prune, and app exit), not just by its own
  threads noticing a dead server. `browser.preview` opens files in the
  existing File tab. Chromium-only operations (`trace.*`, `cpu.*`, `heap.*`,
  `lighthouse`) and downloads/capture files are reported as `unsupported`.
- **3-pane shell**: sidebar (projects → worktrees) with a status dot, exit
  animation on removal, and a fading swinging-bell attention cue; center pane
  with Agent / Run / Setup / Diff / File / PR tabs; right-hand branch-diff
  Changes pane with click-to-view diffs. Keyboard-driven: `Ctrl+K` command
  palette, `Ctrl+1–9` worktrees, `Ctrl+Tab` tabs, `Ctrl+[`/`]` prev/next.
- **macOS custom title bar** (see the Gotchas entry): a titled,
  decorated window whose native title bar is transparent, so the real traffic
  lights float over the sidebar's toolbar row instead of in a bar above the
  app. The platform decision is made in Rust (`window_chrome`) and the
  frontend only styles around it. Linux keeps whichever chrome
  `should_decorate()` chooses (real decorations, or corral's close-only
  controls under a tiling WM).
- **Run panel**: a long-lived per-worktree "Run" command (e.g. `pnpm dev`)
  in its own tab, with best-effort auto-detection of the project's dev
  command (`corral-core::detect`) and one-click target chips: the justfile's
  public recipes when the worktree has one, else the `package.json` scripts
  (lifecycle hooks filtered), run through the detected package manager.
  The command box is a `<textarea>`, so a run command can span several lines
  (`sh -c` gets them as written): Enter submits (the form path, stale-run
  reconcile included), Shift+Enter is a newline, Escape blurs.
- **Files**: a File tab with gitignore-aware tree browsing and image / SVG /
  Markdown previews.
- **Git/PR integration**: fast-forward merge of a worktree's branch into its
  base, and push + open/update a GitHub PR via `gh`, with live CI checks.
- **Self code review**: the Changes header's ghost "Review" button hands the
  active (or a freshly started) agent a review of the branch, run in a
  sub-agent so the read-everything pass stays out of the main conversation
  (`src/lib/review.ts::askAgentToReview`). The scope — base branch plus every
  changed file with line counts — comes from `review_scope` (Rust,
  `corral-core::review`, the same `git::branch_changes` scan the pane shows), so
  the agent never has to infer the base. The prompt is scale-aware
  (`reviewInstructionsMarkdown`): a small branch gets one careful pass; a large
  one gets triage → deep review → verify, with an explicit "skipped ≠ passed"
  rule and a suggested-hotspot list (schema/scaffolding, then new/big files).
  It also names tests that can't fail, and asks the reviewer to run the repo's
  own checks (or say why it couldn't). Findings are published to the Diff view
  as inline annotations: the agent writes a JSON array and calls
  `"$CORRAL_CLI" review --file <path>` (CLI subcommand → `corral-core::review_findings`,
  a keyed store like `worktree_notes` at `review_findings.json`; `publish`
  checks each finding's `line` against that file's diff before storing —
  `line` is required, 1-based and new-side, `0` means file-level, and one the
  diff doesn't show is rejected by name with a nonzero exit; an *entirely*
  rejected payload leaves the previous findings alone rather than clearing
  them), and
  `FileViewer` renders each as a `blocking`/`fix`/`question`/`note` row under
  its `file:line`; a finding on a line the diff doesn't render, or a
  file-level one, leads the file instead of vanishing. Each comment row has
  "Add to chat" (submits to that worktree's own agent) and a dismiss (X) that
  hides it via a separate `review_dismissed.json` store keyed by
  `path:line:title:<occurrence>` — hiding filters, it never deletes, and a re-publish
  (`corral review`) clears the dismissals so a fresh review shows everything.
  Prev/next comment buttons in the File tab header scroll-and-flash the next
  visible comment. The per-file badges (File tab header + Changes rows) count
  only visible findings. It's read-only by design
  (the agent's only writes are publishing: JSON piped to `corral review` on
  stdin, or a per-worktree `--file` it chooses) — style/lint is explicitly out
  of scope.
  The sub-agent hand-off is per harness (`subagentInstructions`): Claude Code →
  `Task`/`general-purpose`, OpenCode → `Task`/`general`, Pi →
  `corral awake -- sh -c 'pi -p'` into a report file (its only non-interactive
  mode).
- **Ticket picker (Linear or GitHub) + attachments**: the header's ticket
  button (also in the command palette) opens a picker on recently-updated
  tickets and attaches the chosen ticket's body to the active session — written
  to a temp file via `save_text_attachment` and referenced by path, the same
  pattern the PR/checks "Add to chat" actions use. **The source is derived, not
  chosen** (`src/lib/tickets.ts::ticketSourceFor`): a stored Linear key means
  Linear, and GitHub issues (via `gh`, the same integration the PR tab uses) are
  the default when there is none — one ticketing system per project is the
  assumption. Neither button label is hardcoded "Linear"; both read
  `useTicketSource`. GitHub calls go through `corral-core::issue` (short-circuits
  to `Error::Gh` with the capability's own sentence when `gh` isn't ready, so a
  missing/signed-out `gh` explains itself and no `gh` process is spawned), and
  list only open issues.
  On the Linear side, both lists (search results and the recent default) exclude
  finished tickets by filtering on the workflow state *type*
  (`completed`/`canceled`) rather than the name, since the type is stable across
  teams that rename "Done" to "Shipped" or "Won't do"; `corral-core::linear`
  also drops any that still slip through, so the picker only ever offers work to
  do.
  Dropping OS files on the terminal (or pasting a clipboard image) inserts
  their quoted paths.
  The API key is a credential and is handled differently from every other
  setting: it is `#[serde(skip)]`, never crosses the IPC boundary, and the
  `linear_*` commands read it backend-side. `corral-core::secret` stores it in
  an owner-only (`0600`) file in the config dir. It used to prefer the OS
  credential store and fall back to that file; the store was dropped because
  corral's macOS builds are ad-hoc signed, so every rebuild changed the
  binary's code identity and macOS asked for the login password again before
  it would let a new build read the key. The file is the honest common
  denominator: no keychain prompt, no Secret Service on Linux (where a
  headless/bare-WM session often has none), one threat model everywhere — the
  key stays out of `settings.json`/`.bak` and is unreadable by other users.
- **Per-project settings**, per-worktree free-text notes (sidebar subtitle,
  untracked), and desktop notifications (with cowboy flair 🤠). Provisioning
  files and the setup command are configured per project; the setup command
  runs automatically on worktree creation unless the project's
  `auto_setup` toggle is off (Setup tab's Re-run still runs it on demand).
- **Terminal font picker**: Settings lists the machine's monospaced families
  (`commands/fonts.rs`, fontdb-backed, cached per process) in the font-family
  `datalist`, and warns when a configured family isn't installed. Blank still
  means the built-in monospace stack; an unavailable family falls back to it
  instead of WebKit's proportional default, which would break xterm's grid.
