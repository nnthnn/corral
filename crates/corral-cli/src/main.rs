//! `corral` — command-line companion for managing Claude Code worktree sessions.

mod awake;

use std::process::Command;

use anyhow::{Context, Result};
use clap::builder::styling::{AnsiColor, Styles};
use clap::{Parser, Subcommand};
use corral_core::worktree::{self, Worktree};
use serde_json::Value;

/// `<crate version> (<short git sha>)`, e.g. `0.1.0 (a1b2c3d)`. The sha comes
/// from `build.rs`, which emits `VERGEN_GIT_SHA` on compile (via the helper
/// shared with the app's build script); outside a git checkout it is `unknown`.
const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), " (", env!("VERGEN_GIT_SHA"), ")");

/// Bold section headers + green usage/literals, applied to both the
/// top-level `--help` and every subcommand's `--help`/`-h`.
fn styles() -> Styles {
    Styles::styled()
        .header(AnsiColor::Yellow.on_default().bold())
        .usage(AnsiColor::Yellow.on_default().bold())
        .literal(AnsiColor::Green.on_default().bold())
        .placeholder(AnsiColor::Cyan.on_default())
        .valid(AnsiColor::Green.on_default())
        .invalid(AnsiColor::Red.on_default())
        .error(AnsiColor::Red.on_default().bold())
}

#[derive(Parser)]
#[command(
    name = "corral",
    version = VERSION,
    about = "Manage parallel Claude Code sessions in isolated git worktrees",
    styles = styles()
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Create a worktree (branch feat/<slug>) and launch claude inside it.
    /// Always uses an auto-picked placeholder name — name it afterward with
    /// `corral rename "<title>"`, which is what sets the title the UI shows
    /// (and what the agent does on its own once it knows the task).
    New {
        project: String,
        /// Create the worktree but don't launch claude.
        #[arg(long)]
        no_agent: bool,
    },
    /// List all active worktrees.
    List,
    /// Open a worktree in `$VISUAL` or `$EDITOR` (falling back to Zed).
    /// The value is shell-split, so `code --wait` and quoted paths with
    /// spaces both work.
    Open {
        /// Worktree to open; defaults to the one containing `cwd`.
        feature: Option<String>,
        /// Disambiguate when the same feature exists in multiple projects.
        /// Only meaningful together with a feature name.
        #[arg(long)]
        project: Option<String>,
    },
    /// Remove a worktree and delete its branch.
    Done {
        feature: String,
        /// Disambiguate when the same feature exists in multiple projects.
        #[arg(long)]
        project: Option<String>,
        /// Keep the feat/<feature> branch after removing the worktree.
        #[arg(long)]
        keep_branch: bool,
    },
    /// Rename a worktree: pass a human-readable name (e.g. "Fix Login
    /// Timeout") and corral derives the kebab-case branch/folder slug from
    /// it automatically. Its physical directory and any running session are
    /// unaffected. Defaults to the worktree containing the current
    /// directory, so an agent running in its own worktree can just run
    /// `corral rename "<name>"`.
    Rename {
        /// Human-readable name; corral slugifies it for the branch and
        /// folder alias.
        new_name: String,
        /// Worktree to rename; defaults to the one containing `cwd`.
        #[arg(long)]
        feature: Option<String>,
        /// Disambiguate when the same feature exists in multiple projects.
        #[arg(long)]
        project: Option<String>,
    },
    /// View or change where new worktrees are created. Note: switching this
    /// does not move worktrees already created under the old root — if you
    /// have existing worktrees under ~/source/worktrees, `set` this to that
    /// path to keep using them.
    Config {
        #[command(subcommand)]
        action: ConfigAction,
    },
    /// Register an existing local git repo as a project corral tracks
    /// (equivalent to the GUI's Add Project folder picker).
    Project {
        #[command(subcommand)]
        action: ProjectAction,
    },
    /// Run a command while holding a system sleep/idle inhibitor, so
    /// long-running background work (scans, test suites, dev servers,
    /// watchers) can't let the machine suspend. Linux uses
    /// `systemd-inhibit`; macOS uses `caffeinate`; Windows uses
    /// `SetThreadExecutionState`. Wrap the long-running command itself, not
    /// a launcher that exits immediately.
    Awake {
        /// Short reason shown by the platform inhibitor (Linux only).
        #[arg(long, default_value = "agent background work")]
        why: String,
        /// Command and arguments to run under the inhibitor. Use `--` before
        /// a command whose own flags start with `-`.
        #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
        command: Vec<String>,
    },
    /// Publish code-review findings for the worktree containing the current
    /// directory, so the Corral app renders them inline in the Diff view —
    /// the local equivalent of PR review comments. Reads a JSON array of
    /// `{ path, line, severity, title, body }` from `--file`, or from stdin
    /// when omitted. Passing an empty array clears any previous findings.
    ///
    /// Each `line` is checked against the branch's diff (1-based, new side;
    /// 0 for a file-level finding). Any finding the diff doesn't show on the
    /// new side is rejected — named on stderr, and the command exits nonzero —
    /// so a comment can't silently land somewhere other than intended. If
    /// *every* finding is rejected, the previous review is left untouched.
    Review {
        /// Worktree to attach findings to; defaults to the one containing
        /// `cwd`.
        #[arg(long)]
        feature: Option<String>,
        /// Disambiguate when the same feature exists in multiple projects.
        #[arg(long)]
        project: Option<String>,
        /// Path to the findings JSON. Reads stdin when omitted.
        #[arg(long)]
        file: Option<std::path::PathBuf>,
    },
    /// Print a read-only snapshot of the machine as corral sees it — resolved
    /// agent/git/gh executables, desktop + WebKit versions, config/data
    /// health, and a list of anything that looks wrong. Meant to be pasted
    /// into a bug report: it never reads the network, never writes to disk,
    /// and summarizes state as counts rather than listing project or
    /// worktree names.
    Doctor {
        /// Machine-readable JSON instead of text.
        #[arg(long, conflicts_with = "markdown")]
        json: bool,
        /// A Markdown code block, ready to paste into a GitHub issue.
        #[arg(long)]
        markdown: bool,
    },
    /// Internal: invoked by Claude Code hooks (Stop / Notification /
    /// UserPromptSubmit) installed into a project's shared
    /// `.claude/settings.local.json` by the Tauri app. Reads the hook's
    /// stdin JSON to resolve which worktree fired it, then forwards a
    /// status update to that corral-app instance over its hook socket.
    /// Always exits 0 — a nonzero exit here must never block Claude Code.
    NotifyHook { event: HookEvent },
}

#[derive(Subcommand)]
enum ConfigAction {
    /// Print the resolved worktrees root and whether it's the default.
    Get,
    /// Set the worktrees root (absolute path, or `~`-prefixed). Existing
    /// worktrees under the previous root are not moved.
    Set { path: String },
    /// Clear the override, reverting to the default (~/corral).
    Reset,
}

#[derive(Subcommand)]
enum ProjectAction {
    /// Register the directory at `path`, deriving its name from the
    /// directory's basename. An existing git repo is registered as-is; an
    /// empty directory is initialized as a fresh repo (main + one empty
    /// commit). Errors if `path` is neither, or a project with that name is
    /// already registered.
    Add { path: String },
    /// Start a brand-new project: creates `<parent>/<name>` (default parent:
    /// `~/source`), initializes it as a git repo with one empty commit, and
    /// registers it. Run `corral new <name>` afterward to create its first
    /// worktree.
    New {
        /// Project (and directory) name. Must be a single path segment.
        name: String,
        /// Directory to create the project in. Defaults to `~/source`.
        #[arg(long)]
        parent: Option<String>,
    },
    /// Stop tracking a registered project, dropping its saved settings, its
    /// worktrees' session/note entries, and any recorded agent session ids.
    /// Nothing on disk is touched — the repo and its worktree directories stay
    /// exactly where they are, and `corral project add` brings it back.
    Remove { name: String },
}

#[derive(Clone, clap::ValueEnum)]
enum HookEvent {
    Waiting,
    Working,
}

impl HookEvent {
    fn as_str(&self) -> &'static str {
        match self {
            HookEvent::Waiting => "waiting",
            HookEvent::Working => "working",
        }
    }
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                tracing_subscriber::EnvFilter::new("corral_cli=info,corral_core=info")
            }),
        )
        .with_writer(std::io::stderr)
        .init();
    tracing::info!("corral cli starting");

    let cli = Cli::parse();
    match cli.command {
        Commands::New { project, no_agent } => cmd_new(&project, no_agent),
        Commands::List => cmd_list(),
        Commands::Open { feature, project } => cmd_open(feature.as_deref(), project.as_deref()),
        Commands::Done {
            feature,
            project,
            keep_branch,
        } => cmd_done(&feature, project.as_deref(), keep_branch),
        Commands::Rename {
            new_name,
            feature,
            project,
        } => cmd_rename(&new_name, feature.as_deref(), project.as_deref()),
        Commands::Config { action } => cmd_config(action),
        Commands::Project { action } => cmd_project(action),
        Commands::Awake { why, command } => awake::run(&why, &command),
        Commands::Review {
            feature,
            project,
            file,
        } => cmd_review(feature.as_deref(), project.as_deref(), file.as_deref()),
        Commands::Doctor { json, markdown } => cmd_doctor(json, markdown),
        Commands::NotifyHook { event } => {
            cmd_notify_hook(&event);
            Ok(())
        }
    }
}

/// Create a worktree on a placeholder (a farm chore) branch and, unless
/// `no_agent`, launch claude in it.
///
/// Deliberately takes no name: the folder/branch slug is never user input, so
/// a freshly created worktree always has an empty title and the session's
/// onboarding briefing tells the agent to `corral rename "<title>"` once it
/// knows the task. A name passed here used to be saved as the title, which
/// locked the agent out of that rename and left the sidebar showing a
/// fabricated title (a title-cased slug like "New Slug"). Titles only ever
/// come from `corral rename` (or the GUI's rename dialog, which uses the same
/// code path), so this can't reintroduce that.
fn cmd_new(project: &str, no_agent: bool) -> Result<()> {
    let feature = corral_core::names::generate(project).context("picking a feature name")?;
    println!("picked feature name: {feature}");

    let wt = worktree::create(project, &feature)
        .with_context(|| format!("creating worktree {project}/{feature}"))?;
    println!("→ {}", wt.path.display());

    if no_agent {
        return Ok(());
    }

    println!("launching claude…");
    let settings = corral_core::settings::load().unwrap_or_default();
    let project_settings = corral_core::project_settings::get(project).unwrap_or_default();
    let claude_bin = if settings.claude_executable_path.trim().is_empty() {
        "claude"
    } else {
        settings.claude_executable_path.trim()
    };
    if corral_core::bin::resolve_executable(claude_bin).is_none() {
        anyhow::bail!(
            "{}",
            corral_core::bin::missing_executable_error(
                corral_core::harness::Harness::Claude,
                claude_bin
            )
        );
    }
    let cli_path = corral_core::bin::corral_cli_path();
    let cli_arg = cli_path
        .as_deref()
        .map(|p| p.to_string_lossy().into_owned());
    let status = Command::new(claude_bin)
        .current_dir(&wt.path)
        .arg("--append-system-prompt")
        .arg(corral_core::onboarding::system_prompt(
            project,
            &feature,
            // `corral new` just created this worktree, so it's still on its
            // placeholder name — `wt.title` is empty here. That's what makes
            // the agent rename itself once it knows the task.
            &wt.title,
            &settings.extra_instructions,
            settings.co_author_trailer,
            &project_settings.project_prompt,
            cli_arg.as_deref(),
        ))
        // The briefing tells the agent to run corral through `$CORRAL_CLI`;
        // export it the same way the desktop app does.
        .envs(
            cli_arg
                .iter()
                .map(|p| (corral_core::onboarding::CLI_PATH_ENV, p)),
        )
        .status()
        .with_context(|| format!("failed to launch `{claude_bin}`"))?;
    if !status.success() {
        anyhow::bail!("claude exited with status {status}");
    }
    Ok(())
}

fn cmd_list() -> Result<()> {
    let worktrees = worktree::list().context("listing worktrees")?;
    if worktrees.is_empty() {
        println!(
            "no worktrees under {}",
            corral_core::config::worktrees_root()?.display()
        );
        return Ok(());
    }
    for wt in &worktrees {
        println!("{}  [{}]", label(wt), wt.branch);
        if let Some(s) = &wt.status {
            let dirty = if s.is_dirty() {
                let conflicts = if s.conflicts > 0 {
                    format!(" !{}", s.conflicts)
                } else {
                    String::new()
                };
                format!(
                    "  ~{} +{} ?{}{}",
                    s.modified + s.staged,
                    s.staged,
                    s.untracked,
                    conflicts
                )
            } else {
                "  clean".to_string()
            };
            println!("    ↑{} ↓{}{}", s.ahead, s.behind, dirty);
        }
    }
    Ok(())
}

fn cmd_open(feature: Option<&str>, project: Option<&str>) -> Result<()> {
    validate_open_args(feature, project)?;
    let wt = match feature {
        Some(f) => resolve(f, project)?,
        None => {
            // Same default as `rename`/`review`: the worktree containing the
            // cwd, so an agent in its own PTY can just run `corral open`.
            let cwd = std::env::current_dir().context("getting current directory")?;
            worktree::Worktree::from_path(&cwd)
                .context("not inside a corral-managed worktree (pass a feature explicitly)")?
        }
    };
    let editor = editor_command(
        std::env::var("VISUAL").ok().as_deref(),
        std::env::var("EDITOR").ok().as_deref(),
        is_existing_executable,
    );
    let path = wt.path.to_string_lossy().into_owned();
    let args = open_args(&editor, &path);
    Command::new(&editor.program)
        .args(&args)
        .spawn()
        .with_context(|| {
            format!(
                "failed to launch `{}` (is it on your PATH?)",
                editor.program
            )
        })?;
    println!("opened {} with {}", label(&wt), editor.program);
    Ok(())
}

/// The argument list `corral open` hands the resolved editor: the editor's
/// own `$EDITOR` args, then the worktree path — and for Zed its `-n` new-window
/// flag, placed *before* the user's args so a value ending in `--` can't turn
/// it into a positional operand (Zed would otherwise try to open a file
/// literally named `-n`; its own flags still parse before `--`).
///
/// Split out so the ordering is pinned by a test rather than only by eye.
fn open_args(editor: &EditorInvocation, path: &str) -> Vec<String> {
    let mut args = editor.args.clone();
    if is_zed(&editor.program) {
        args.insert(0, "-n".to_string());
    }
    args.push(path.to_string());
    args
}

/// `--project` only disambiguates a named feature; with no feature there is
/// nothing to narrow (the cwd worktree decides the project), so accepting it
/// silently would be a lie. Split out so the rule is unit-testable without a
/// worktrees root.
fn validate_open_args(feature: Option<&str>, project: Option<&str>) -> Result<()> {
    if feature.is_none() && project.is_some() {
        anyhow::bail!(
            "--project only narrows a named feature; omit it to open the worktree containing the cwd"
        );
    }
    Ok(())
}

/// The editor `corral open` launches, parsed from the classic `$VISUAL` /
/// `$EDITOR` pair. `$VISUAL` wins when both are set and non-blank.
///
/// The value is not run through a shell, but it is parsed the way a shell
/// would split it — `shell_words::split` honours single/double quotes and
/// backslash escapes — so `code --wait` becomes program + flag and a quoted
/// path with spaces (`"/Applications/My Apps/zed" -w`) stays one argument.
/// If the quoting is malformed the whole value is taken as one program
/// name, which is the pre-splitting behaviour: an editor whose path happens
/// to contain a quote still launches instead of being mangled.
///
/// With neither set (or both blank), fall back to Zed (the editor the app's
/// Open with menu offers first). Zed's CLI is `zed` on macOS, but Linux
/// packages still install `zeditor` in places (Arch, nixpkgs) — so the
/// fallback picks whichever exists on PATH, preferring `zed`.
fn editor_command(
    visual: Option<&str>,
    editor: Option<&str>,
    exists: impl Fn(&str) -> bool,
) -> EditorInvocation {
    let from_env = [visual, editor]
        .into_iter()
        .flatten()
        .find(|value| !value.trim().is_empty());
    match from_env {
        Some(value) => {
            let whole = value.trim();
            match shell_words::split(whole) {
                Ok(tokens) if !tokens.is_empty() => {
                    let mut tokens = tokens.into_iter();
                    EditorInvocation {
                        program: tokens.next().unwrap_or_default(),
                        args: tokens.collect(),
                    }
                }
                // Malformed quoting (or only whitespace, which the `.find`
                // above already filtered): keep the historical behaviour of
                // one program, no args.
                _ => EditorInvocation {
                    program: whole.to_string(),
                    args: Vec::new(),
                },
            }
        }
        None => EditorInvocation {
            program: default_editor(&exists).to_string(),
            args: Vec::new(),
        },
    }
}

struct EditorInvocation {
    program: String,
    args: Vec<String>,
}

/// The fallback editor when neither `$VISUAL` nor `$EDITOR` is set: `zed`
/// if it's on PATH, else `zeditor` (Linux packages often ship only the
/// `zeditor` name), else `zed` so the launch error names the common one.
fn default_editor(exists: &impl Fn(&str) -> bool) -> &'static str {
    ["zed", "zeditor"]
        .into_iter()
        .find(|name| exists(name))
        .unwrap_or("zed")
}

/// Whether `program` names an existing executable (a path, or a bare name on
/// PATH) — the real check behind the fallback editor pick.
fn is_existing_executable(program: &str) -> bool {
    corral_core::bin::resolve_executable(program).is_some()
}

/// Same rule as `commands::system::is_zed` in the app: a path whose file
/// name is `zed` or `zeditor` — the legacy Linux name some packages still
/// ship, and it takes the same `-n` new-window flag. Matched on the file
/// name so `/opt/zed/bin/zed` still gets `-n`.
fn is_zed(program: &str) -> bool {
    std::path::Path::new(program)
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| name == "zed" || name == "zeditor")
}

fn cmd_done(feature: &str, project: Option<&str>, keep_branch: bool) -> Result<()> {
    let wt = resolve(feature, project)?;
    worktree::remove(&wt.project, &wt.feature, !keep_branch)
        .with_context(|| format!("removing worktree {}", label(&wt)))?;
    println!("removed {}", label(&wt));
    Ok(())
}

fn cmd_rename(new_name: &str, feature: Option<&str>, project: Option<&str>) -> Result<()> {
    let wt = match feature {
        Some(f) => resolve(f, project)?,
        None => {
            // Resolve by the directory containing the cwd rather than the
            // project/feature pair alone: a renamed worktree keeps its
            // *original* directory name, so the pair is not what the user
            // sees, and a second rename from the same directory must work.
            let cwd = std::env::current_dir().context("getting current directory")?;
            worktree::Worktree::from_path(&cwd)
                .context("not inside a corral-managed worktree (pass --feature explicitly)")?
        }
    };
    let renamed = worktree::rename(&wt.project, &wt.feature, new_name)
        .with_context(|| format!("renaming worktree {}", label(&wt)))?;
    println!("renamed to {} [{}]", label(&renamed), renamed.branch);
    Ok(())
}

fn cmd_review(
    feature: Option<&str>,
    project: Option<&str>,
    file: Option<&std::path::Path>,
) -> Result<()> {
    // Same resolution as `rename`: explicit `--feature` wins, else the
    // worktree whose directory contains the cwd — which is how the reviewer
    // agent, running inside its own worktree, publishes without arguments.
    // `Worktree::from_path` (not the raw project/feature pair) so a renamed
    // worktree resolves from its original directory, exactly as `rename` does.
    let wt = match feature {
        Some(f) => resolve(f, project)?,
        None => {
            let cwd = std::env::current_dir().context("getting current directory")?;
            worktree::Worktree::from_path(&cwd)
                .context("not inside a corral-managed worktree (pass --feature explicitly)")?
        }
    };
    let json = match file {
        Some(path) => std::fs::read_to_string(path)
            .with_context(|| format!("reading findings from {}", path.display()))?,
        None => {
            use std::io::Read;
            let mut s = String::new();
            std::io::stdin()
                .read_to_string(&mut s)
                .context("reading findings from stdin")?;
            s
        }
    };
    // Accept the bare array the agent is asked to write; tolerate an object
    // wrapping it (`{ "findings": [...] }`) so a hand-written file that
    // mirrors the store's shape also works.
    let value: serde_json::Value =
        serde_json::from_str(&json).context("findings are not valid JSON")?;
    let array = value.get("findings").cloned().unwrap_or(value);
    let findings: Vec<corral_core::review_findings::Finding> = serde_json::from_value(array)
        .context(
            "findings are not in the expected shape (each one needs `path`, \
             `line` and `title`; `line` is required, and 0 means the whole file)",
        )?;
    let key = corral_core::agent_session::key(&wt.project, &wt.feature);
    let dir = review_dir(&wt)?;
    // `line` is documented as the new-side line, but nothing checked it, so an
    // old-side line (e.g. from a pure deletion) was stored and then rendered
    // as a file-level note — an innocuous-looking comment making a different
    // claim than the agent meant (DEV-110). `publish` checks every finding
    // against the branch's diff and names the ones it rejects: the agent
    // thinks it published, so a silent drop is worse than a visible error.
    let report = corral_core::review_findings::publish(&dir, &key, findings)
        .with_context(|| format!("checking findings against {}'s diff", label(&wt)))?;
    let saved = report.accepted.len();
    if !report.stored {
        // Nothing was accepted, so nothing was stored — which must not read
        // as "this branch is clean": the previous review stays put.
        eprintln!(
            "rejected every finding; {}'s existing review comments were left as they were",
            label(&wt)
        );
    } else if saved == 0 {
        println!("cleared review findings for {}", label(&wt));
    } else {
        println!(
            "saved {saved} review finding{} for {}",
            if saved == 1 { "" } else { "s" },
            label(&wt)
        );
    }
    for rejected in &report.rejected {
        eprintln!("  rejected: {rejected}");
    }
    if !report.rejected.is_empty() {
        anyhow::bail!("fix the rejected findings listed above and publish again");
    }
    Ok(())
}

fn cmd_doctor(json: bool, markdown: bool) -> Result<()> {
    let report = corral_core::diagnostics::collect(VERSION, "corral");
    if json {
        // stdout only: `doctor`'s own tracing lines go to stderr, so the JSON
        // stays pipeable into `jq`.
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else if markdown {
        print!("{}", corral_core::diagnostics::render_markdown(&report));
    } else {
        print!("{}", corral_core::diagnostics::render_text(&report));
    }
    Ok(())
}

fn cmd_config(action: ConfigAction) -> Result<()> {
    match action {
        ConfigAction::Get => {
            let settings = corral_core::settings::load().context("loading settings")?;
            let resolved =
                corral_core::config::worktrees_root().context("resolving worktrees root")?;
            let kind = if settings.worktrees_root.trim().is_empty() {
                "default"
            } else {
                "override"
            };
            println!("{} ({kind})", resolved.display());
            Ok(())
        }
        ConfigAction::Set { path } => {
            validate_worktrees_root_input(&path)?;
            let mut settings = corral_core::settings::load().context("loading settings")?;
            settings.worktrees_root = path.trim().to_string();
            corral_core::settings::save(&settings).context("saving settings")?;
            let resolved =
                corral_core::config::worktrees_root().context("resolving worktrees root")?;
            println!("worktrees root set to {}", resolved.display());
            Ok(())
        }
        ConfigAction::Reset => {
            let mut settings = corral_core::settings::load().context("loading settings")?;
            settings.worktrees_root = String::new();
            corral_core::settings::save(&settings).context("saving settings")?;
            let resolved =
                corral_core::config::worktrees_root().context("resolving worktrees root")?;
            println!("worktrees root reset to default: {}", resolved.display());
            Ok(())
        }
    }
}

fn cmd_project(action: ProjectAction) -> Result<()> {
    match action {
        ProjectAction::Add { path } => {
            let canonical =
                std::fs::canonicalize(&path).with_context(|| format!("resolving {path}"))?;
            let name = corral_core::project_create::register_existing(&canonical)
                .with_context(|| format!("registering {}", canonical.display()))?;
            println!("registered {name} -> {}", canonical.display());
            Ok(())
        }
        ProjectAction::New { name, parent } => {
            let path = corral_core::project_create::create(&name, parent.as_deref().unwrap_or(""))
                .with_context(|| format!("creating project {name}"))?;
            println!("created {name} -> {}", path.display());
            println!("next: corral new {name}");
            Ok(())
        }
        ProjectAction::Remove { name } => {
            // Mirrors the GUI's `remove_project`, minus its process cleanup
            // (the CLI has no sessions of its own running): clear the
            // per-worktree stores so a later re-add doesn't inherit stale
            // notes, titles, or resume an agent session from before the
            // removal.
            let keys: Vec<String> = worktree::list()
                .with_context(|| format!("listing worktrees before removing {name}"))?
                .iter()
                .filter(|w| w.project == name)
                .map(|w| corral_core::agent_session::key(&w.project, &w.feature))
                .collect();
            // Prefix sweep too: `worktree::list()` only returns *registered*
            // projects' worktrees, so a feature whose directory is already gone
            // (or one re-added later under the same slug) would otherwise keep
            // its session/note/title/review state. Same pair the GUI's
            // `remove_project` clears — keep the two in step.
            corral_core::worktree::clear_project_state(&name);
            // Redundant with the prefix sweep above (a subset of it), kept to
            // mirror the GUI's `remove_project` exactly; harmless double clear.
            corral_core::worktree::clear_worktree_state(&keys);
            corral_core::project_settings::unregister(&name)
                .with_context(|| format!("removing project {name}"))?;
            println!("removed {name} (its files are untouched)");
            Ok(())
        }
    }
}

/// Rejects input that isn't usable as a worktrees root: empty/whitespace,
/// or a relative path that isn't `~`-prefixed. Mirrors the GUI form's
/// validation rule (see `SettingsForm.tsx`).
fn validate_worktrees_root_input(path: &str) -> Result<()> {
    let trimmed = path.trim();
    if trimmed.is_empty() || !(trimmed.starts_with('/') || trimmed.starts_with('~')) {
        return Err(corral_core::Error::InvalidWorktreesRoot(path.to_string()).into());
    }
    Ok(())
}

/// Resolve a feature or slug (optionally scoped to a project) to a single
/// worktree.
fn resolve(feature: &str, project: Option<&str>) -> Result<Worktree> {
    match project {
        Some(p) => worktree::list()?
            .into_iter()
            .find(|w| w.project == p && (w.feature == feature || w.slug == feature))
            .with_context(|| format!("no worktree {p}/{feature}")),
        None => worktree::find_by_feature(feature)
            .or_else(|_| {
                let mut matches: Vec<Worktree> = worktree::list()?
                    .into_iter()
                    .filter(|w| w.slug == feature)
                    .collect();
                if matches.len() > 1 {
                    return Err(corral_core::Error::WorktreeNotFound(feature.to_string()));
                }
                matches
                    .pop()
                    .ok_or_else(|| corral_core::Error::WorktreeNotFound(feature.to_string()))
            })
            .map_err(Into::into),
    }
}

/// The checkout of the worktree `corral review` publishes findings for: the
/// same `<worktrees_root>/<project>/<feature>` path `review_scope` resolves,
/// so a finding is checked against exactly the diff the Diff view shows.
/// (`Worktree::path` comes from the `list()` scan `resolve` does for a name
/// match, which is a different concern — the slug it returns is for the
/// label.)
fn review_dir(wt: &Worktree) -> Result<std::path::PathBuf> {
    let dir = corral_core::config::worktree_path(&wt.project, &wt.feature)?;
    anyhow::ensure!(
        dir.is_dir(),
        "worktree directory for {} is missing: {}",
        label(wt),
        dir.display()
    );
    Ok(dir)
}

fn label(wt: &Worktree) -> String {
    format!("{}/{}", wt.project, wt.slug)
}

#[derive(serde::Deserialize)]
struct HookInput {
    cwd: String,
    hook_event_name: Option<String>,
    transcript_path: Option<String>,
    /// In-flight background work reported by Claude Code's `Stop` hook.
    /// A `Stop` with entries here means the turn paused while a shell,
    /// subagent, monitor, etc. keeps running — not that the session is done.
    #[serde(default)]
    background_tasks: Vec<Value>,
}

/// Extracted so it's unit-testable without stdin/env/socket I/O.
fn parse_hook_input(stdin_json: &str) -> Result<HookInput> {
    serde_json::from_str(stdin_json).context("parsing hook stdin JSON")
}

/// Claude Code fires `Stop` when a turn ends even if background work launched
/// during it is still in flight; its hook input lists those tasks in
/// `background_tasks`. Treat only those stops as "working" — the session is
/// paused, not done. When the task finishes, Claude wakes into a new turn
/// (`UserPromptSubmit` reports working), and that turn's `Stop` with an empty
/// list settles the status back to waiting.
///
/// Scheduled wakeups (`session_crons`) are deliberately not included: no work
/// is running in the meantime, and marking a far-off cron "working" would also
/// keep corral's sleep inhibitor on indefinitely.
fn reported_event(event: &HookEvent, input: &HookInput) -> HookEvent {
    if matches!(event, HookEvent::Waiting)
        && input.hook_event_name.as_deref() == Some("Stop")
        && !input.background_tasks.is_empty()
    {
        HookEvent::Working
    } else {
        event.clone()
    }
}

/// Longest raw summary text forwarded off this machine before the frontend
/// does its own markdown-stripping/truncation for display — just a safety
/// cap so one giant final message can't balloon the hook-socket payload.
const MAX_RAW_SUMMARY_LEN: usize = 2000;

/// Best-effort: pulls the text of the last assistant turn out of a Claude
/// Code transcript (JSONL, one message per line), for use as a one-line
/// "what did it just do" summary. Returns `None` on any I/O/parse failure or
/// if no assistant entry has text content — callers treat that as "leave the
/// previous summary alone" rather than an error worth surfacing.
fn extract_last_assistant_summary(transcript_path: &str) -> Option<String> {
    let contents = std::fs::read_to_string(transcript_path).ok()?;
    for line in contents.lines().rev() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry.get("type").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(blocks) = entry.pointer("/message/content").and_then(Value::as_array) else {
            continue;
        };
        let text: String = blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" ");
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        return Some(truncate_on_char_boundary(text, MAX_RAW_SUMMARY_LEN));
    }
    None
}

/// Truncates `s` to at most `max` bytes without splitting a UTF-8 codepoint.
/// `String::truncate` panics when the cut lands inside a multi-byte character,
/// and this input is arbitrary assistant text (emoji, curly quotes, CJK), so
/// the notify hook — which must never fail — can't use it directly.
fn truncate_on_char_boundary(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// Best-effort: any failure (corral-app not running, socket gone, unknown
/// worktree) is logged and swallowed, never propagated — see `NotifyHook`'s
/// doc comment on why this must always exit 0.
fn cmd_notify_hook(event: &HookEvent) {
    if let Err(e) = try_notify_hook(event) {
        tracing::debug!("notify-hook: not delivered: {e:#}");
    }
}

fn try_notify_hook(event: &HookEvent) -> Result<()> {
    use std::io::{Read, Write};

    let mut stdin_json = String::new();
    std::io::stdin()
        .read_to_string(&mut stdin_json)
        .context("reading hook stdin")?;
    let input = parse_hook_input(&stdin_json)?;
    let event = reported_event(event, &input);
    let cwd = std::path::PathBuf::from(&input.cwd);

    let (project, feature) = corral_core::config::resolve_worktree_from_path(&cwd)
        .context("resolving worktree from cwd")?;
    let id = corral_core::agent_session::key(&project, &feature);

    // Only a genuine `Stop` (not the `Notification`/`UserPromptSubmit` events
    // that also map to `HookEvent::Waiting`/`Working`, see `hooks.rs`) marks
    // the end of a turn with real assistant text worth summarizing.
    let summary = if input.hook_event_name.as_deref() == Some("Stop") {
        input
            .transcript_path
            .as_deref()
            .and_then(extract_last_assistant_summary)
    } else {
        None
    };

    let socket =
        std::env::var(corral_core::hooks::HOOK_SOCKET_ENV).context("CORRAL_HOOK_SOCKET not set")?;
    let mut stream =
        std::os::unix::net::UnixStream::connect(&socket).context("connecting to hook socket")?;
    let payload = serde_json::json!({ "id": id, "event": event.as_str(), "summary": summary });
    writeln!(stream, "{payload}").context("writing to hook socket")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hook_input_extracts_the_cwd_field() {
        let stdin = r#"{"session_id":"abc","cwd":"/tmp/foo","hook_event_name":"Stop"}"#;
        assert_eq!(parse_hook_input(stdin).unwrap().cwd, "/tmp/foo");
    }

    #[test]
    fn parse_hook_input_rejects_missing_cwd() {
        assert!(parse_hook_input(r#"{"session_id":"abc"}"#).is_err());
    }

    #[test]
    fn parse_hook_input_extracts_event_name_and_transcript_path() {
        let stdin =
            r#"{"cwd":"/tmp/foo","hook_event_name":"Stop","transcript_path":"/tmp/t.jsonl"}"#;
        let input = parse_hook_input(stdin).unwrap();
        assert_eq!(input.hook_event_name.as_deref(), Some("Stop"));
        assert_eq!(input.transcript_path.as_deref(), Some("/tmp/t.jsonl"));
    }

    #[test]
    fn parse_hook_input_allows_missing_event_name_and_transcript_path() {
        let input = parse_hook_input(r#"{"cwd":"/tmp/foo"}"#).unwrap();
        assert!(input.hook_event_name.is_none());
        assert!(input.transcript_path.is_none());
        assert!(input.background_tasks.is_empty());
    }

    #[test]
    fn parse_hook_input_reads_background_tasks() {
        let input = parse_hook_input(
            r#"{"cwd":"/tmp/foo","hook_event_name":"Stop","background_tasks":[{"id":"t1","type":"shell"}]}"#,
        )
        .unwrap();
        assert_eq!(input.background_tasks.len(), 1);
    }

    fn stop_input(background_tasks: Vec<Value>) -> HookInput {
        HookInput {
            cwd: "/tmp/foo".to_string(),
            hook_event_name: Some("Stop".to_string()),
            transcript_path: None,
            background_tasks,
        }
    }

    #[test]
    fn stop_with_background_tasks_reports_working() {
        let input = stop_input(vec![serde_json::json!({ "id": "t1", "type": "shell" })]);
        assert_eq!(
            reported_event(&HookEvent::Waiting, &input).as_str(),
            "working"
        );
    }

    #[test]
    fn stop_without_background_tasks_reports_waiting() {
        let input = stop_input(Vec::new());
        assert_eq!(
            reported_event(&HookEvent::Waiting, &input).as_str(),
            "waiting"
        );
    }

    #[test]
    fn non_stop_waiting_event_ignores_background_tasks() {
        // Only Stop's own list describes end-of-turn background work.
        // A Notification still means the user is needed for that prompt.
        let input = HookInput {
            cwd: "/tmp/foo".to_string(),
            hook_event_name: Some("Notification".to_string()),
            transcript_path: None,
            background_tasks: vec![serde_json::json!({ "id": "t1" })],
        };
        assert_eq!(
            reported_event(&HookEvent::Waiting, &input).as_str(),
            "waiting"
        );
    }

    #[test]
    fn working_event_is_never_downgraded() {
        let input = stop_input(vec![serde_json::json!({ "id": "t1" })]);
        assert_eq!(
            reported_event(&HookEvent::Working, &input).as_str(),
            "working"
        );
    }

    fn write_transcript(dir: &std::path::Path, lines: &[&str]) -> std::path::PathBuf {
        let path = dir.join("transcript.jsonl");
        std::fs::write(&path, lines.join("\n")).unwrap();
        path
    }

    #[test]
    fn extract_last_assistant_summary_takes_the_last_assistant_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_transcript(
            dir.path(),
            &[
                r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"do the thing"}]}}"#,
                r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Working on it."}]}}"#,
                r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Fixed the bug."}]}}"#,
            ],
        );
        assert_eq!(
            extract_last_assistant_summary(path.to_str().unwrap()),
            Some("Fixed the bug.".to_string())
        );
    }

    #[test]
    fn extract_last_assistant_summary_joins_multiple_text_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_transcript(
            dir.path(),
            &[
                r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Part one."},{"type":"tool_use","name":"Bash"},{"type":"text","text":"Part two."}]}}"#,
            ],
        );
        assert_eq!(
            extract_last_assistant_summary(path.to_str().unwrap()),
            Some("Part one. Part two.".to_string())
        );
    }

    #[test]
    fn extract_last_assistant_summary_skips_text_less_assistant_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_transcript(
            dir.path(),
            &[
                r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Real summary."}]}}"#,
                r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash"}]}}"#,
            ],
        );
        assert_eq!(
            extract_last_assistant_summary(path.to_str().unwrap()),
            Some("Real summary.".to_string())
        );
    }

    #[test]
    fn extract_last_assistant_summary_returns_none_for_missing_file() {
        assert!(extract_last_assistant_summary("/nonexistent/path.jsonl").is_none());
    }

    #[test]
    fn extract_last_assistant_summary_returns_none_when_no_assistant_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_transcript(
            dir.path(),
            &[
                r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}"#,
            ],
        );
        assert!(extract_last_assistant_summary(path.to_str().unwrap()).is_none());
    }

    #[test]
    fn extract_last_assistant_summary_does_not_panic_on_a_multibyte_truncation_boundary() {
        // A string whose byte `MAX_RAW_SUMMARY_LEN` falls inside a multi-byte
        // character: `String::truncate` would panic here, aborting the hook.
        let prefix = "a".repeat(MAX_RAW_SUMMARY_LEN - 1);
        let text = format!("{prefix}é and more text");
        let dir = tempfile::tempdir().unwrap();
        let line = serde_json::json!({
            "type": "assistant",
            "message": { "role": "assistant", "content": [{ "type": "text", "text": text }] },
        })
        .to_string();
        let path = write_transcript(dir.path(), &[&line]);
        let summary = extract_last_assistant_summary(path.to_str().unwrap()).unwrap();
        assert!(summary.len() <= MAX_RAW_SUMMARY_LEN);
        assert!(summary.starts_with(&prefix));
    }

    #[test]
    fn truncate_on_char_boundary_keeps_short_strings_intact() {
        assert_eq!(truncate_on_char_boundary("hello", 2000), "hello");
    }

    #[test]
    fn truncate_on_char_boundary_backs_off_to_a_boundary() {
        // "é" is 2 bytes, so cutting at 1 must yield an empty string, and
        // cutting at 3 must yield just "é".
        assert_eq!(truncate_on_char_boundary("é", 1), "");
        assert_eq!(truncate_on_char_boundary("é", 3), "é");
    }

    #[test]
    fn open_without_a_feature_parses_as_a_cwd_defaulted_command() {
        let cli = Cli::try_parse_from(["corral", "open"]).unwrap();
        let Commands::Open { feature, project } = cli.command else {
            panic!("expected open");
        };
        assert!(feature.is_none());
        assert!(project.is_none());
    }

    #[test]
    fn open_rejects_project_without_a_feature() {
        // `--project` with no feature narrows nothing; silently ignoring it
        // made `corral open --project foo` look scoped when it wasn't.
        let err = validate_open_args(None, Some("corral")).unwrap_err();
        assert!(
            err.to_string().contains("--project only narrows"),
            "unexpected error: {err}"
        );
        assert!(validate_open_args(None, None).is_ok());
        assert!(validate_open_args(Some("hulling"), Some("corral")).is_ok());
        assert!(validate_open_args(Some("hulling"), None).is_ok());
    }

    /// Nothing on the host is consulted by these parsing tests.
    fn nothing_exists(_: &str) -> bool {
        false
    }

    #[test]
    fn editor_command_prefers_visual_over_editor() {
        let picked = editor_command(Some("nvim"), Some("code"), nothing_exists);
        assert_eq!(picked.program, "nvim");
        assert!(picked.args.is_empty());
    }

    #[test]
    fn editor_command_falls_back_to_editor_when_visual_is_unset_or_blank() {
        assert_eq!(
            editor_command(None, Some("code"), nothing_exists).program,
            "code"
        );
        assert_eq!(
            editor_command(Some("   "), Some("code"), nothing_exists).program,
            "code"
        );
    }

    #[test]
    fn editor_command_splits_flags_out_of_the_environment() {
        // `code --wait` etc. are the common values people put in $EDITOR.
        let picked = editor_command(None, Some("  code --wait  "), nothing_exists);
        assert_eq!(picked.program, "code");
        assert_eq!(picked.args, vec!["--wait".to_string()]);
    }

    #[test]
    fn editor_command_honours_quotes_around_a_path_with_spaces() {
        // A quoted path (`"/Applications/Sublime Text.app/…/subl" -w`) stays
        // one argument — whitespace splitting would chop it in half.
        let picked = editor_command(
            None,
            Some(r#""/Applications/Sublime Text.app/Contents/MacOS/subl" -w"#),
            nothing_exists,
        );
        assert_eq!(
            picked.program,
            "/Applications/Sublime Text.app/Contents/MacOS/subl"
        );
        assert_eq!(picked.args, vec!["-w".to_string()]);

        let single = editor_command(Some("'/tmp/a b/ed' -w"), None, nothing_exists);
        assert_eq!(single.program, "/tmp/a b/ed");
        assert_eq!(single.args, vec!["-w".to_string()]);
    }

    #[test]
    fn editor_command_keeps_zed_new_window_behaviour_for_a_quoted_zed_path() {
        // Quoting a spaced Zed install must still resolve to `zed` as the
        // program — `is_zed` reads `editor.program`, not the raw env value.
        let picked = editor_command(
            Some(r#""/Applications/My Apps/zed" -w"#),
            None,
            nothing_exists,
        );
        assert_eq!(picked.program, "/Applications/My Apps/zed");
        assert!(is_zed(&picked.program));
    }

    #[test]
    fn editor_command_falls_back_to_the_whole_value_on_malformed_quoting() {
        // An unclosed quote is not a shell value; keep the pre-splitting
        // behaviour (one program, no args) rather than mangling the path.
        let picked = editor_command(None, Some(r#""/tmp/a b/ed -w"#), nothing_exists);
        assert_eq!(picked.program, r#""/tmp/a b/ed -w"#);
        assert!(picked.args.is_empty());
    }

    #[test]
    fn editor_command_falls_back_to_zed_when_available() {
        // Neither variable set (or set to blank) → Zed, the same first choice
        // the app's Open with menu offers.
        let only_zed = |value: &str| value == "zed";
        assert_eq!(editor_command(None, None, only_zed).program, "zed");
        let blank = editor_command(Some(""), Some("  "), only_zed);
        assert_eq!(blank.program, "zed");
        assert!(blank.args.is_empty());
    }

    #[test]
    fn editor_command_falls_back_to_zeditor_when_zed_is_missing() {
        // Linux packages often ship only the older `zeditor` name; the
        // fallback must find it instead of spawning a nonexistent `zed`.
        let only_zeditor = |value: &str| value == "zeditor";
        assert_eq!(editor_command(None, None, only_zeditor).program, "zeditor");
    }

    #[test]
    fn editor_command_names_zed_when_neither_is_installed() {
        // Neither found: the launch error should name the common one.
        assert_eq!(editor_command(None, None, nothing_exists).program, "zed");
    }

    #[test]
    fn open_args_put_zed_flag_before_user_args_and_path_last() {
        let zed_w = editor_command(Some("zed -w"), None, nothing_exists);
        assert_eq!(open_args(&zed_w, "/wt"), ["-n", "-w", "/wt"]);

        // The case the front-insert exists for: a `--` in `$EDITOR` must stay
        // after `-n`, or Zed reads `-n` as a file name.
        let zed_dash = editor_command(Some("zed --"), None, nothing_exists);
        assert_eq!(open_args(&zed_dash, "/wt"), ["-n", "--", "/wt"]);

        // The legacy Linux binary is the same CLI and gets the same flag.
        let legacy = editor_command(Some("zeditor"), None, nothing_exists);
        assert_eq!(open_args(&legacy, "/wt"), ["-n", "/wt"]);

        // Other editors get their args as written and then the path.
        let code = editor_command(Some("code --wait"), None, nothing_exists);
        assert_eq!(open_args(&code, "/wt"), ["--wait", "/wt"]);
    }

    #[test]
    fn is_zed_matches_the_zed_and_legacy_zeditor_commands() {
        assert!(is_zed("zed"));
        assert!(is_zed("zeditor"));
        assert!(is_zed("/Applications/Zed.app/Contents/MacOS/zed"));
        assert!(is_zed("/usr/bin/zeditor"));
        assert!(!is_zed("code"));
        assert!(!is_zed("zed-helper"));
    }

    #[test]
    fn config_get_parses() {
        let cli = Cli::try_parse_from(["corral", "config", "get"]).unwrap();
        assert!(matches!(
            cli.command,
            Commands::Config {
                action: ConfigAction::Get
            }
        ));
    }

    #[test]
    fn awake_parses_a_command_after_double_dash() {
        let cli = Cli::try_parse_from(["corral", "awake", "--", "sleep", "1"]).unwrap();
        let Commands::Awake { why, command } = cli.command else {
            panic!("expected awake");
        };
        assert_eq!(why, "agent background work");
        assert_eq!(command, vec!["sleep".to_string(), "1".to_string()]);
    }

    #[test]
    fn awake_parses_a_custom_reason_and_hyphenated_arguments() {
        let cli = Cli::try_parse_from([
            "corral",
            "awake",
            "--why",
            "map 9 scan",
            "--",
            "bash",
            "-c",
            "echo hi",
        ])
        .unwrap();
        let Commands::Awake { why, command } = cli.command else {
            panic!("expected awake");
        };
        assert_eq!(why, "map 9 scan");
        assert_eq!(
            command,
            vec!["bash".to_string(), "-c".to_string(), "echo hi".to_string()]
        );
    }

    #[test]
    fn awake_requires_a_command() {
        assert!(Cli::try_parse_from(["corral", "awake"]).is_err());
        assert!(Cli::try_parse_from(["corral", "awake", "--why", "x"]).is_err());
    }

    #[test]
    fn config_set_parses_with_path() {
        let cli = Cli::try_parse_from(["corral", "config", "set", "~/corral"]).unwrap();
        match cli.command {
            Commands::Config {
                action: ConfigAction::Set { path },
            } => assert_eq!(path, "~/corral"),
            _ => panic!("expected Config(Set)"),
        }
    }

    #[test]
    fn config_reset_parses() {
        let cli = Cli::try_parse_from(["corral", "config", "reset"]).unwrap();
        assert!(matches!(
            cli.command,
            Commands::Config {
                action: ConfigAction::Reset
            }
        ));
    }

    #[test]
    fn project_add_parses_with_path() {
        let cli = Cli::try_parse_from(["corral", "project", "add", "/tmp/some-repo"]).unwrap();
        match cli.command {
            Commands::Project {
                action: ProjectAction::Add { path },
            } => assert_eq!(path, "/tmp/some-repo"),
            _ => panic!("expected Project(Add)"),
        }
    }

    #[test]
    fn validate_worktrees_root_input_accepts_absolute_path() {
        assert!(validate_worktrees_root_input("/mnt/data/worktrees").is_ok());
    }

    #[test]
    fn validate_worktrees_root_input_accepts_tilde_path() {
        assert!(validate_worktrees_root_input("~/corral").is_ok());
    }

    #[test]
    fn validate_worktrees_root_input_rejects_relative_path() {
        assert!(validate_worktrees_root_input("relative/path").is_err());
    }

    #[test]
    fn validate_worktrees_root_input_rejects_empty() {
        assert!(validate_worktrees_root_input("").is_err());
        assert!(validate_worktrees_root_input("   ").is_err());
    }
}
