//! Embeds the short git commit sha into `corral --version` as
//! `VERGEN_GIT_SHA`. The probing and the watch set are shared with the app's
//! build script (`src-tauri/build.rs`) through this one file, so the two can't
//! drift — see its header for why the watches are what they are.

#[path = "../corral-core/build-support/commit_sha.rs"]
mod commit_sha;

fn main() {
    commit_sha::emit();
}
