//! Fixture for rs-keyring-hop-on-runtime. Every `BAD:` line must be reported
//! and every `GOOD:` line must not be. Run with `just conventions-test`.
//!
//! This file deliberately lives outside `secret.rs`; the rule ignores that one
//! path, where the hop is supposed to hop.

#[tauri::command]
pub async fn save(cfg: State<C>) -> Result<(), String> {
    on_keyring_thread(|| secret::get(LINEAR_API_KEY, &cfg)) // BAD: inline on the async task
        .ok_or_else(|| "no store".to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn probe() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| on_keyring_thread(|| 1)) // GOOD: off the runtime
        .await
        .map_err(|e| e.to_string())
}

pub fn call_wrapper() -> Option<u8> {
    secret::on_keyring_thread(|| 1) // BAD: the qualified spelling too
}

pub fn call_wrapper_spawned() -> std::thread::JoinHandle<Option<u8>> {
    std::thread::spawn(|| secret::on_keyring_thread(|| 1)) // GOOD: its own thread
}

pub fn unrelated() -> Option<u8> {
    other::on_keyring_thread(|| 1) // GOOD: not the secret helper
}
