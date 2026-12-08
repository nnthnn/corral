//! Fixture for rs-settings-credential-field.

#[derive(Default)]
pub struct Settings {
    pub editor_command: String,       // GOOD
    pub linear_api_key: String,       // GOOD: the documented #[serde(skip)] exception
    pub linear_api_key_set: bool,     // GOOD
    pub github_token: String,         // BAD
    pub auth_password: Option<String>, // BAD
    pub show_sidebar: bool,           // GOOD
}

pub struct NotSettings {
    // GOOD: only `Settings` is checked. (`rs-credential-inline` reports it;
    // this fixture's BAD/GOOD lines are counted against this rule alone.)
    pub api_key: String,
}
