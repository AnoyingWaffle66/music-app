//! The token this device got when it paired with a server, kept in the OS
//! credential store under the server's id.

use keyring::Entry;

const SERVICE: &str = "com.selfhosted.musicplayer.server";

fn entry(server_id: &str) -> Result<Entry, String> {
    if server_id.is_empty() || server_id.len() > 128 {
        return Err("Invalid server id".into());
    }

    Entry::new(SERVICE, server_id).map_err(|error| format!("Credential store unavailable: {}", error))
}

/// The saved token for `server_id`, or None if this device isn't paired.
#[tauri::command]
pub fn server_token_get(server_id: String) -> Result<Option<String>, String> {
    match entry(&server_id)?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!("Couldn't read the server token: {}", error)),
    }
}

#[tauri::command]
pub fn server_token_set(server_id: String, token: String) -> Result<(), String> {
    entry(&server_id)?
        .set_password(&token)
        .map_err(|error| format!("Couldn't save the server token: {}", error))
}

#[tauri::command]
pub fn server_token_delete(server_id: String) -> Result<(), String> {
    match entry(&server_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(format!("Couldn't remove the server token: {}", error)),
    }
}

/// A starting name for this device on the server: the computer's name.
#[tauri::command]
pub fn default_device_name() -> String {
    ["COMPUTERNAME", "HOSTNAME"]
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|value| !value.trim().is_empty()))
        .or_else(|| {
            std::fs::read_to_string("/etc/hostname")
                .ok()
                .map(|name| name.trim().to_string())
                .filter(|name| !name.is_empty())
        })
        .unwrap_or_else(|| "This computer".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Touches the real OS credential store, so it only runs on request:
    /// `cargo test -p music-player -- --ignored credential`.
    #[test]
    #[ignore]
    fn credential_round_trip() {
        let id = format!("test-{}", std::process::id());

        assert_eq!(server_token_get(id.clone()).unwrap(), None);
        server_token_set(id.clone(), "secret".into()).unwrap();
        assert_eq!(server_token_get(id.clone()).unwrap().as_deref(), Some("secret"));
        server_token_delete(id.clone()).unwrap();
        assert_eq!(server_token_get(id.clone()).unwrap(), None);
        // Deleting what isn't there is fine.
        server_token_delete(id).unwrap();
    }
}
