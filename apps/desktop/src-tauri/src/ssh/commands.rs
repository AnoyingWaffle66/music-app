//! Tauri commands for the server connection: setting a server up,
//! reconnecting, and removing it.

use std::{sync::Arc, time::Duration};

use keyring::Entry;
use serde::{Deserialize, Serialize};
use tauri::{path::BaseDirectory, AppHandle, Emitter, Manager, State};

use super::setup::Update;
use super::{
    authorized_line, connect, decode_key, encode_key, new_device_key, open_tunnel,
    Live, SignIn, SshError, SshResult, SshState, Target, KEY_COMMENT_PREFIX,
};

const KEY_SERVICE: &str = "com.selfhosted.musicplayer.ssh";
const PROGRESS_EVENT: &str = "ssh:progress";
const PROGRAM_RESOURCE: &str = "resources/server/music-server-x86_64-linux";
/// How long a freshly started server gets to answer.
const START_TIMEOUT: Duration = Duration::from_secs(20);

fn key_entry(target: &Target) -> SshResult<Entry> {
    Entry::new(KEY_SERVICE, &target.key_id()).map_err(|error| SshError::other(format!("Credential store unavailable: {}", error)))
}

fn saved_key(target: &Target) -> SshResult<Option<String>> {
    match key_entry(target)?.get_password() {
        Ok(pem) => Ok(Some(pem)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(SshError::other(format!("Couldn't read this device's key: {}", error))),
    }
}

fn forget_key(target: &Target) {
    if let Ok(entry) = key_entry(target) {
        let _ = entry.delete_credential();
    }
}

fn store_key(target: &Target, pem: &str) -> SshResult<()> {
    key_entry(target)?
        .set_password(pem)
        .map_err(|error| SshError::other(format!("Couldn't save this device's key: {}", error)))
}

/// Runs a credential-store call off the async runtime. On Linux the store's
/// blocking API drives its own runtime (zbus), which panics if started from
/// inside a tokio worker.
async fn off_runtime<T: Send + 'static>(job: impl FnOnce() -> SshResult<T> + Send + 'static) -> SshResult<T> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|error| SshError::other(format!("Credential store task failed: {}", error)))?
}

/// The server program this app carries, and its hash (to spot upgrades).
fn program(app: &AppHandle) -> Option<(Vec<u8>, String)> {
    let path = app.path().resolve(PROGRAM_RESOURCE, BaseDirectory::Resource).ok()?;
    let bytes = std::fs::read(path).ok()?;
    let hash = blake3::hash(&bytes).to_hex().to_string();
    Some((bytes, hash))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
    host: String,
    port: Option<u16>,
    user: String,
    /// Only when setting up (may be empty); never stored.
    password: Option<String>,
    /// The server's identity from the first connection; None the first time.
    host_key: Option<String>,
    /// Also get a code to pair this device with.
    want_pairing_code: bool,
    /// Labels this device's key on the server.
    device_name: String,
    /// Where a new install keeps the music. Setting up without it stops
    /// with `NeedsLibraryDir` if the server isn't installed yet.
    #[serde(default)]
    library_dir: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
    /// The server, through the tunnel.
    url: String,
    host_key: String,
    installed: bool,
    /// Set when the server was just updated to the program this app carries.
    updated: Option<Update>,
    /// The server's version, when it's newer than the program this app
    /// carries (left as it is; this app should be updated).
    newer_server: Option<String>,
    pairing_code: Option<String>,
    sign_in: SignIn,
}

/// Labels this device's key in `authorized_keys`: the app's marker, then the
/// device's name, kept to characters safe in a shell's single quotes.
fn key_comment(device_name: &str) -> String {
    let name: String = device_name
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'))
        .take(48)
        .collect();
    format!("{} {}", KEY_COMMENT_PREFIX, name.trim()).trim().to_string()
}

fn progress(app: &AppHandle, step: &str) {
    let _ = app.emit(PROGRESS_EVENT, step);
}

/// Connects to the server (setting it up first if needed), makes sure the
/// app's server program runs there (updating it if it runs another), and
/// opens the tunnel to it.
#[tauri::command]
pub async fn ssh_connect(app: AppHandle, request: ConnectRequest, state: State<'_, Arc<SshState>>) -> Result<ConnectResult, SshError> {
    let target = Target {
        host: request.host.trim().to_string(),
        port: request.port.unwrap_or(22),
        user: request.user.trim().to_string(),
    };

    if target.host.is_empty() || target.user.is_empty() {
        return Err(SshError::other("Enter the server's address and your username on it."));
    }

    progress(&app, "connecting");

    // Setting up (the form sends a password, maybe empty); reconnects don't.
    let setting_up = request.password.is_some();

    let saved = off_runtime({
        let target = target.clone();
        move || saved_key(&target)
    })
    .await?
    .map(|pem| decode_key(&pem))
    .transpose()?;

    // While setting up, this device's key exists (and is kept) before the
    // first sign-in: on a server that only accepts keys, the user adds it to
    // `authorized_keys` themselves, and the next try signs in with it.
    let device_key = match saved {
        Some(key) => Some(key),
        None if setting_up => {
            let key = new_device_key(&key_comment(&request.device_name))?;
            let pem = encode_key(&key)?;
            off_runtime({
                let target = target.clone();
                move || store_key(&target, &pem)
            })
            .await?;
            Some(key)
        }
        None => None,
    };

    let session = match connect(&target, request.host_key.clone(), device_key.as_ref(), setting_up, request.password.as_deref()).await {
        Err(SshError::AuthFailed { message, methods, .. }) if setting_up => {
            let public_key = device_key.as_ref().map(authorized_line).transpose()?;
            return Err(SshError::AuthFailed { message, methods, public_key });
        }
        other => other?,
    };

    // Signed in some other way: give this device its own key, so neither
    // the password nor the user's keys are needed again.
    if matches!(session.sign_in, SignIn::Password | SignIn::KeyboardInteractive | SignIn::UserKey) {
        if let Some(key) = &device_key {
            session.authorize_key(&authorized_line(key)?).await?;
        }
    }

    // Still "connecting" while checking the installed server: "installing"
    // or "updating" only shows when the program is actually replaced.
    let program = program(&app);
    let ready = session
        .ensure_server(
            program.as_ref().map(|(bytes, hash)| (bytes.as_slice(), hash.as_str())),
            request.library_dir.as_deref(),
            setting_up,
            |step| progress(&app, step),
        )
        .await?;

    let handle = session.handle.clone();
    let (tunnel_port, tunnel) = open_tunnel(handle, ready.port).await?;
    let live = Live { session, tunnel_port, tunnel };
    let url = live.url();

    // Already running (the usual case): leave it be. Otherwise start it.
    let up = answers(&health_client()?, &url).await;

    if !up {
        progress(&app, "starting");

        if ready.start_if_down {
            live.session.start_server().await?;
        }
    }

    wait_until_up(&url).await?;

    let pairing_code = if request.want_pairing_code {
        progress(&app, "pairing");
        Some(live.session.pairing_code().await?)
    } else {
        None
    };

    let result = ConnectResult {
        url,
        host_key: live.session.host_key.clone(),
        installed: ready.installed,
        updated: ready.updated,
        newer_server: ready.newer_server,
        pairing_code,
        sign_in: live.session.sign_in,
    };

    // Replaces (and so closes) any earlier connection.
    let previous = state.current.lock().await.replace(live);
    if let Some(previous) = previous {
        previous.session.close().await;
    }

    Ok(result)
}

fn health_client() -> SshResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|error| SshError::other(error.to_string()))
}

/// Whether the server answers through the tunnel.
async fn answers(http: &reqwest::Client, url: &str) -> bool {
    http.get(format!("{}/api/health", url))
        .send()
        .await
        .is_ok_and(|response| response.status().is_success())
}

async fn wait_until_up(url: &str) -> SshResult<()> {
    let http = health_client()?;
    let deadline = tokio::time::Instant::now() + START_TIMEOUT;

    loop {
        if answers(&http, url).await {
            return Ok(());
        }

        if tokio::time::Instant::now() > deadline {
            return Err(SshError::other(
                "The server program was installed but didn't start. Its log is ~/.music-server/server.log on the server.",
            ));
        }

        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Moves the server's music folder to `path` and restarts the server, which
/// scans it. Songs in the old folder stay there. Returns the folder as saved.
#[tauri::command]
pub async fn ssh_set_library_dir(path: String, state: State<'_, Arc<SshState>>) -> Result<String, SshError> {
    let current = state.current.lock().await;
    let live = current.as_ref().ok_or_else(|| SshError::other("Not connected to the server."))?;

    let library = live.session.set_library_dir(&path).await?;
    wait_until_up(&live.url()).await?;

    Ok(library.path)
}

/// Restarts the server over SSH and waits until it answers again.
#[tauri::command]
pub async fn ssh_restart_server(state: State<'_, Arc<SshState>>) -> Result<(), SshError> {
    let current = state.current.lock().await;
    let live = current.as_ref().ok_or_else(|| SshError::other("Not connected to the server."))?;

    live.session.restart_server().await?;
    wait_until_up(&live.url()).await
}

/// Whether the connection (and so the tunnel) is up.
#[tauri::command]
pub async fn ssh_connected(state: State<'_, Arc<SshState>>) -> Result<bool, SshError> {
    let current = state.current.lock().await;
    Ok(current.as_ref().is_some_and(|live| !live.session.handle.is_closed()))
}

#[tauri::command]
pub async fn ssh_disconnect(state: State<'_, Arc<SshState>>) -> Result<(), SshError> {
    if let Some(live) = state.current.lock().await.take() {
        live.session.close().await;
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoveMode {
    /// Remove the server and all it keeps, and every device's key.
    Wipe,
    /// Only this device leaves: its key no longer signs in.
    Leave,
}

/// Removes the server (or just this device from it) over the current
/// connection, then forgets this device's key.
#[tauri::command]
pub async fn ssh_remove(mode: RemoveMode, state: State<'_, Arc<SshState>>) -> Result<(), SshError> {
    let live = state
        .current
        .lock()
        .await
        .take()
        .ok_or_else(|| SshError::other("Not connected to the server."))?;

    let target = live.session.target.clone();
    let result = match mode {
        RemoveMode::Wipe => live.session.wipe().await,
        RemoveMode::Leave => match off_runtime({
            let target = target.clone();
            move || saved_key(&target)
        })
        .await?
        .map(|pem| decode_key(&pem)).transpose()? {
            Some(key) => live.session.revoke_key(&authorized_line(&key)?).await,
            None => Ok(()),
        },
    };

    live.session.close().await;
    result?;
    off_runtime(move || {
        forget_key(&target);
        Ok(())
    })
    .await
}

/// Forgets this device's key for a server without contacting it (it's gone).
#[tauri::command]
pub fn ssh_forget(host: String, port: Option<u16>, user: String) {
    forget_key(&Target { host, port: port.unwrap_or(22), user });
}

/// Whether this build carries the server program (it can set servers up).
#[tauri::command]
pub fn ssh_can_install(app: AppHandle) -> bool {
    program(&app).is_some()
}

#[cfg(test)]
mod tests {
    use super::key_comment;

    #[test]
    fn key_comment_is_shell_safe() {
        assert_eq!(key_comment("Josh's PC"), "music-app Joshs PC");
        assert_eq!(key_comment("a'; rm -rf ~ #"), "music-app a rm -rf");
        assert_eq!(key_comment(""), "music-app");
    }
}
