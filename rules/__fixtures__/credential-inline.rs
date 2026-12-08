//! Fixture for rs-credential-inline. Every `BAD:` line must be reported, and
//! none of the `GOOD:` lines may be: the rule is "no credential-shaped struct
//! field outside `Settings`", with `Settings::linear_api_key` as the one field
//! the rest of the codebase is allowed to read a key out of.
//!
//! (The fixture is scanned by every rule in the project, so settings here are
//! shaped so the sibling rule — which only looks inside `Settings` — has
//! nothing of its own to report.)

pub struct Settings {
    pub editor_command: String,
    pub linear_api_key: String, // GOOD: the one credential field Settings may hold
    pub linear_api_key_set: bool, // GOOD: the presence flag, not a value
}

struct Sibling {
    pub api_key: String, // BAD: a credential parked in another struct
    pub github_token: Option<String>, // BAD
    pub db_password: String, // BAD
    pub display_name: String, // GOOD: not credential-shaped
}

/// A test double with the server's generated password. Reported, because the
/// rule cannot know the difference — which is the point: it is on the audited
/// list in `scripts/check-conventions.sh`, not silently exempt.
struct TestServer {
    password: String, // BAD
}
