//! Reaching the user's server over SSH: their own account on it, usually
//! through Tailscale. Everything the app does with the server goes through
//! here:
//!
//! - signing in (this device's key, else the user's own SSH keys from
//!   `~/.ssh` while setting up, else no authentication as Tailscale SSH
//!   allows, else the password as typed, which may be empty, else
//!   keyboard-interactive with it), remembering the host key on first use
//!   and refusing a changed one;
//! - giving this device its own key on the server, so the password is only
//!   needed once and never stored;
//! - installing, upgrading and starting the server program (`setup.rs`);
//! - a local tunnel, `127.0.0.1:<port>` → the server's `127.0.0.1:<port>`,
//!   which the rest of the app uses as the server's address.

pub mod commands;
mod setup;

use std::{collections::HashSet, sync::Arc, time::Duration};

use russh::{
    client::{self, AuthResult, Handle, KeyboardInteractiveAuthResponse},
    keys::{
        ssh_key::{private::Ed25519Keypair, LineEnding},
        agent::{client::AgentClient, AgentIdentity},
        HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate,
    },
    ChannelMsg,
};
use serde::Serialize;
use tokio::{net::TcpListener, sync::Mutex};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const KEEPALIVE: Duration = Duration::from_secs(30);
/// Keys this app adds to `authorized_keys` carry this, so they're found again.
pub const KEY_COMMENT_PREFIX: &str = "music-app";

/// Errors sent to the frontend as `{ kind, message }`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SshError {
    /// Couldn't reach the address (offline, wrong name, Tailscale off).
    Unreachable { message: String },
    /// The server's identity differs from the one remembered: refused.
    HostKeyChanged { message: String },
    /// Setting up a server this computer doesn't know yet (not in
    /// `~/.ssh/known_hosts`). Nothing was sent to it: the user checks
    /// `fingerprint` and connects again with it as the expected host key.
    ConfirmHostKey {
        message: String,
        fingerprint: String,
        /// e.g. `ssh-ed25519`.
        algorithm: String,
    },
    /// No sign-in method worked. `methods` is what the server offered.
    /// While setting up, `public_key` is this device's key, for the user to
    /// add to the server's `authorized_keys` themselves (needed when the
    /// server only accepts keys and this computer has none it trusts).
    AuthFailed {
        message: String,
        methods: Vec<String>,
        #[serde(rename = "publicKey")]
        public_key: Option<String>,
    },
    /// Setting up a new server: the user chooses where the music goes
    /// (`suggested` is the default), then connects again with it.
    NeedsLibraryDir { message: String, suggested: String },
    /// The server isn't something the app can set up (e.g. not Linux x86_64).
    Unsupported { message: String },
    Other { message: String },
}

impl SshError {
    pub fn other(message: impl Into<String>) -> Self {
        Self::Other { message: message.into() }
    }
}

impl From<russh::Error> for SshError {
    fn from(error: russh::Error) -> Self {
        Self::other(format!("SSH: {}", error))
    }
}

pub type SshResult<T> = Result<T, SshError>;

/// Where and as whom.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub user: String,
}

impl Target {
    /// Names this account's secrets in the credential store.
    pub fn key_id(&self) -> String {
        format!("{}@{}:{}", self.user, self.host, self.port)
    }
}

/// SHA-256 fingerprint, as `ssh-keygen -l` shows it.
pub fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

pub struct Client {
    /// The host key remembered from the first connection, if any.
    expected: Option<String>,
    /// The host key this connection saw.
    seen: Arc<std::sync::Mutex<Option<PublicKey>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let key = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(certificate) => PublicKey::from(certificate.public_key().clone()),
        };
        let seen = fingerprint(&key);
        *self.seen.lock().unwrap_or_else(|p| p.into_inner()) = Some(key);

        // Without an expected key the handshake goes on, but `connect` asks
        // the user (or `known_hosts`) before signing in.
        Ok(self.expected.as_ref().is_none_or(|expected| *expected == seen))
    }
}

/// What `~/.ssh/known_hosts` says about a server's key.
#[derive(Debug, PartialEq, Eq)]
enum KnownHost {
    /// The user's SSH client already trusts this key for this host.
    Trusted,
    /// It remembers a different key of the same kind (at that line).
    Changed(usize),
    Unknown,
}

fn known_host(target: &Target, key: &PublicKey, known_hosts: Option<&std::path::Path>) -> KnownHost {
    let checked = match known_hosts {
        Some(path) => russh::keys::check_known_hosts_path(&target.host, target.port, key, path),
        None => russh::keys::check_known_hosts(&target.host, target.port, key),
    };

    match checked {
        Ok(true) => KnownHost::Trusted,
        Err(russh::keys::Error::KeyChanged { line }) => KnownHost::Changed(line),
        // Not listed, no file, or a line it can't read: ask.
        _ => KnownHost::Unknown,
    }
}

/// Asks the user to check a new server's identity, with how to find it on
/// the server.
fn confirm_host_key(target: &Target, key: &PublicKey) -> SshError {
    let algorithm = key.algorithm().as_str().to_string();
    let file = match key.algorithm() {
        russh::keys::Algorithm::Ed25519 => "ed25519",
        russh::keys::Algorithm::Ecdsa { .. } => "ecdsa",
        russh::keys::Algorithm::Rsa { .. } => "rsa",
        _ => "*",
    };
    let fingerprint = fingerprint(key);

    SshError::ConfirmHostKey {
        message: format!(
            "This computer hasn't connected to {} before. Before your password or keys are sent, check that this is your server: \
             its fingerprint should be {} ({}). To see it, run this on the server: ssh-keygen -lf /etc/ssh/ssh_host_{}_key.pub",
            target.host, fingerprint, algorithm, file
        ),
        fingerprint,
        algorithm,
    }
}

/// How this connection signed in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SignIn {
    DeviceKey,
    /// One of the user's own keys in `~/.ssh`.
    UserKey,
    None,
    Password,
    KeyboardInteractive,
}

pub struct Session {
    pub handle: Arc<Handle<Client>>,
    pub target: Target,
    pub host_key: String,
    pub sign_in: SignIn,
}

/// A fresh Ed25519 key for this device.
pub fn new_device_key(comment: &str) -> SshResult<PrivateKey> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|error| SshError::other(error.to_string()))?;
    let mut key = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
    key.set_comment(comment);
    Ok(key)
}

pub fn encode_key(key: &PrivateKey) -> SshResult<String> {
    key.to_openssh(LineEnding::LF)
        .map(|pem| pem.to_string())
        .map_err(|error| SshError::other(error.to_string()))
}

pub fn decode_key(pem: &str) -> SshResult<PrivateKey> {
    PrivateKey::from_openssh(pem).map_err(|error| SshError::other(format!("The saved device key is unreadable: {}", error)))
}

/// The `authorized_keys` line for `key`.
pub fn authorized_line(key: &PrivateKey) -> SshResult<String> {
    key.public_key().to_openssh().map_err(|error| SshError::other(error.to_string()))
}

fn methods(remaining: &russh::MethodSet) -> Vec<String> {
    remaining.iter().map(|method| format!("{:?}", method).to_lowercase()).collect()
}

/// The user's own keys, as `ssh` would find them: every unencrypted
/// private key in `~/.ssh` (whatever its name), plus how many were skipped
/// for having a passphrase (those are reached through the agent instead).
pub struct UserKeys {
    pub keys: Vec<PrivateKey>,
    pub with_passphrase: usize,
}

pub fn user_keys() -> UserKeys {
    let mut found = UserKeys { keys: Vec::new(), with_passphrase: 0 };
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    let Some(dir) = home.map(|home| std::path::PathBuf::from(home).join(".ssh")) else { return found };
    let Ok(entries) = std::fs::read_dir(dir) else { return found };

    let mut paths: Vec<_> = entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).collect();
    // `id_*` first, as `ssh` tries them.
    paths.sort_by_key(|path| (!path.file_name().is_some_and(|n| n.to_string_lossy().starts_with("id_")), path.clone()));

    for path in paths.into_iter().take(64) {
        let small = std::fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() < 32 * 1024);
        let Some(pem) = small.then(|| std::fs::read_to_string(&path).ok()).flatten() else { continue };
        if !pem.contains("PRIVATE KEY") {
            continue;
        }
        match PrivateKey::from_openssh(pem.trim()) {
            Ok(key) if key.is_encrypted() => found.with_passphrase += 1,
            Ok(key) => found.keys.push(key),
            Err(_) => {}
        }
    }

    found
}

fn is_rsa(key: &PublicKey) -> bool {
    matches!(key.algorithm(), russh::keys::Algorithm::Rsa { .. })
}

/// Signs in with the keys the user's SSH agent holds (that's how a
/// passphrase-protected key is used without asking for the passphrase).
/// Keys already in `tried` (the same key as a file in `~/.ssh`) are skipped.
async fn sign_in_with_agent<R>(
    handle: &mut Handle<Client>,
    user: &str,
    mut agent: AgentClient<R>,
    tried: &mut HashSet<String>,
    offered: &mut Vec<String>,
) -> bool
where
    R: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send,
{
    let Ok(identities) = agent.request_identities().await else { return false };

    for identity in identities {
        if handle.is_closed() {
            break;
        }
        let AgentIdentity::PublicKey { key, .. } = identity else { continue };
        if !tried.insert(fingerprint(&key)) {
            continue;
        }
        let hash = is_rsa(&key).then_some(HashAlg::Sha512);

        match handle.authenticate_publickey_with(user, key, hash, &mut agent).await {
            Ok(result) => {
                if signed_in(result, offered) {
                    return true;
                }
            }
            Err(_) => {}
        }
    }

    false
}

/// Tries the agent, if one is running.
async fn try_agent(handle: &mut Handle<Client>, user: &str, tried: &mut HashSet<String>, offered: &mut Vec<String>) -> bool {
    #[cfg(unix)]
    {
        if let Ok(agent) = AgentClient::connect_env().await {
            return sign_in_with_agent(handle, user, agent, tried, offered).await;
        }
    }

    #[cfg(windows)]
    {
        // Windows' own OpenSSH agent, then Pageant.
        if let Ok(agent) = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await {
            if sign_in_with_agent(handle, user, agent, tried, offered).await {
                return true;
            }
        }
        if let Ok(agent) = AgentClient::connect_pageant().await {
            return sign_in_with_agent(handle, user, agent, tried, offered).await;
        }
    }

    false
}

/// Whether an attempt signed in; if not, notes what the server still offers.
/// A server that hung up answers nothing, which leaves `offered` as it was.
fn signed_in(result: AuthResult, offered: &mut Vec<String>) -> bool {
    match result {
        AuthResult::Success => true,
        AuthResult::Failure { remaining_methods, .. } => {
            let remaining = methods(&remaining_methods);
            if !remaining.is_empty() {
                *offered = remaining;
            }
            false
        }
    }
}

/// The server hung up. OpenSSH does that after `MaxAuthTries` (6 by
/// default) failed sign-ins, which a computer with several keys reaches.
fn dropped(error: &russh::Error) -> bool {
    matches!(error, russh::Error::SendError | russh::Error::Disconnect)
}

/// An attempt that the server hanging up counts as failed.
fn attempt(result: Result<AuthResult, russh::Error>, offered: &mut Vec<String>) -> SshResult<bool> {
    match result {
        Ok(result) => Ok(signed_in(result, offered)),
        Err(error) if dropped(&error) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// The password, then keyboard-interactive answered with it.
async fn sign_in_with_password(handle: &mut Handle<Client>, user: &str, password: &str, offered: &mut Vec<String>) -> Result<Option<SignIn>, russh::Error> {
    if signed_in(handle.authenticate_password(user, password).await?, offered) {
        return Ok(Some(SignIn::Password));
    }
    if handle.is_closed() {
        return Err(russh::Error::Disconnect);
    }

    let mut response = handle.authenticate_keyboard_interactive_start(user, None).await?;

    // Answer every prompt with the password, a few rounds at most.
    for _ in 0..4 {
        match response {
            KeyboardInteractiveAuthResponse::Success => return Ok(Some(SignIn::KeyboardInteractive)),
            KeyboardInteractiveAuthResponse::Failure { remaining_methods, .. } => {
                signed_in(AuthResult::Failure { remaining_methods, partial_success: false }, offered);
                break;
            }
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let answers = prompts.iter().map(|_| password.to_string()).collect();
                response = handle.authenticate_keyboard_interactive_respond(answers).await?;
            }
        }
    }

    Ok(None)
}

fn with_hash(key: &PrivateKey) -> PrivateKeyWithHashAlg {
    // RSA keys sign with SHA-512 (rsa-sha2-512), as current servers expect.
    let hash = is_rsa(key.public_key()).then_some(HashAlg::Sha512);
    PrivateKeyWithHashAlg::new(Arc::new(key.clone()), hash)
}

/// Connects and signs in: this device's key, then (only when `own_keys`,
/// while setting up) the user's own keys from `~/.ssh` and their SSH agent,
/// then no authentication, then the password (as typed, which may be
/// empty), then keyboard-interactive. Each key is offered once; if the
/// server hangs up on too many of them, the password goes over a new
/// connection to the same server.
pub async fn connect(
    target: &Target,
    expected_host_key: Option<String>,
    device_key: Option<&PrivateKey>,
    own_keys: bool,
    password: Option<&str>,
) -> SshResult<Session> {
    let (mut handle, host_key) = open(target, expected_host_key).await?;

    let user = target.user.as_str();
    let mut offered = Vec::new();
    let mut tried = HashSet::new();
    let mut sign_in = None;

    let user_keys = if own_keys { user_keys() } else { UserKeys { keys: Vec::new(), with_passphrase: 0 } };
    let keys = device_key
        .map(|key| (key, SignIn::DeviceKey))
        .into_iter()
        .chain(user_keys.keys.iter().map(|key| (key, SignIn::UserKey)));

    for (key, kind) in keys {
        if sign_in.is_some() || handle.is_closed() {
            break;
        }
        if !tried.insert(fingerprint(key.public_key())) {
            continue;
        }
        if attempt(handle.authenticate_publickey(user, with_hash(key)).await, &mut offered)? {
            sign_in = Some(kind);
        }
    }

    if sign_in.is_none() && own_keys && !handle.is_closed() && try_agent(&mut handle, user, &mut tried, &mut offered).await {
        sign_in = Some(SignIn::UserKey);
    }

    if sign_in.is_none() && !handle.is_closed() && attempt(handle.authenticate_none(user).await, &mut offered)? {
        sign_in = Some(SignIn::None);
    }

    let accepts_password = |offered: &Vec<String>| offered.is_empty() || offered.iter().any(|m| m != "publickey");

    if let (None, Some(password), true) = (sign_in, password, accepts_password(&offered)) {
        // Its identity was just checked, so the new connection expects it.
        let mut fresh = false;
        if handle.is_closed() {
            handle = open(target, Some(host_key.clone())).await?.0;
            fresh = true;
        }

        sign_in = match sign_in_with_password(&mut handle, user, password, &mut offered).await {
            Err(error) if dropped(&error) && !fresh => {
                handle = open(target, Some(host_key.clone())).await?.0;
                sign_in_with_password(&mut handle, user, password, &mut offered).await?
            }
            other => other?,
        };
    }

    let Some(sign_in) = sign_in else {
        let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
        let keys_only = !offered.is_empty() && offered.iter().all(|m| m == "publickey");
        return Err(SshError::AuthFailed {
            message: match (password.is_some(), keys_only) {
                (true, true) if user_keys.with_passphrase > 0 => format!(
                    "The server only accepts SSH keys for {}. Your key here has a passphrase and isn't loaded in an SSH agent: run ssh-add, then press Set up server again. Or add this device's key below to the server.",
                    target.user
                ),
                (true, true) => format!(
                    "The server only accepts SSH keys for {}, and this computer has none it trusts. Add this device's key below to the server, then press Set up server again.",
                    target.user
                ),
                (true, false) => format!("The server refused the login for {}. Check the username and password.", target.user),
                (false, _) => format!(
                    "The server no longer accepts this device's login for {}. Set the server up again from Settings.",
                    target.user
                ),
            },
            methods: offered,
            public_key: None,
        });
    };

    Ok(Session { handle: Arc::new(handle), target: target.clone(), host_key, sign_in })
}

/// Connects and checks the server's identity (against `expected_host_key`,
/// else `~/.ssh/known_hosts`, else the user confirms it). Nothing is sent
/// before that. Returns the connection and the identity's fingerprint.
async fn open(target: &Target, expected_host_key: Option<String>) -> SshResult<(Handle<Client>, String)> {
    let config = Arc::new(client::Config {
        keepalive_interval: Some(KEEPALIVE),
        inactivity_timeout: None,
        ..Default::default()
    });

    let seen = Arc::new(std::sync::Mutex::new(None));
    let client = Client { expected: expected_host_key.clone(), seen: seen.clone() };

    let connecting = client::connect(config, (target.host.as_str(), target.port), client);
    let connected = tokio::time::timeout(CONNECT_TIMEOUT, connecting).await;

    let seen_public_key = || seen.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let seen_key = || seen_public_key().map(|key| fingerprint(&key));

    let handle = match connected {
        Err(_) => {
            return Err(SshError::Unreachable {
                message: format!("{} didn't answer. Check the address, and that Tailscale is on.", target.host),
            })
        }
        Ok(Ok(handle)) => handle,
        Ok(Err(error)) => {
            if let (Some(expected), Some(seen)) = (&expected_host_key, seen_key()) {
                if *expected != seen {
                    return Err(SshError::HostKeyChanged {
                        message: format!(
                            "The server at {} isn't the one this app set up: its identity changed (was {}, now {}). If the server was reinstalled, remove it in Settings and set it up again.",
                            target.host, expected, seen
                        ),
                    });
                }
            }

            return Err(match error {
                russh::Error::IO(io) => SshError::Unreachable { message: format!("Couldn't reach {}: {}", target.host, io) },
                other => SshError::from(other),
            });
        }
    };

    let public_key = seen_public_key().ok_or_else(|| SshError::other("The server didn't identify itself."))?;
    let host_key = fingerprint(&public_key);

    // A server seen for the first time: trusted only if the user's SSH
    // client already trusts it; otherwise the user checks it first. Either
    // way nothing (no password, no key) is sent before that.
    if expected_host_key.is_none() {
        let refusal = match known_host(target, &public_key, None) {
            KnownHost::Trusted => None,
            KnownHost::Changed(line) => Some(SshError::HostKeyChanged {
                message: format!(
                    "The server at {} isn't the one your SSH client knows: its identity ({}) differs from the one in ~/.ssh/known_hosts (line {}). \
                     Someone may be intercepting the connection. If the server was reinstalled, update known_hosts first.",
                    target.host, host_key, line
                ),
            }),
            KnownHost::Unknown => Some(confirm_host_key(target, &public_key)),
        };

        if let Some(error) = refusal {
            let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
            return Err(error);
        }
    }

    Ok((handle, host_key))
}

/// What a command printed and how it ended.
#[derive(Debug, Default)]
pub struct Output {
    pub status: Option<u32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl Output {
    pub fn ok(&self) -> bool {
        self.status == Some(0)
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).trim().to_string()
    }

    pub fn error_text(&self) -> String {
        let stderr = String::from_utf8_lossy(&self.stderr).trim().to_string();
        if stderr.is_empty() { self.text() } else { stderr }
    }
}

impl Session {
    /// Runs `command` in the user's shell, feeding it `stdin`.
    pub async fn exec(&self, command: &str, stdin: Option<&[u8]>) -> SshResult<Output> {
        let mut channel = self.handle.channel_open_session().await?;
        channel.exec(true, command).await?;

        if let Some(stdin) = stdin {
            channel.data(stdin).await?;
        }
        channel.eof().await?;

        let mut output = Output::default();

        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => output.stdout.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, .. } => output.stderr.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => output.status = Some(exit_status),
                ChannelMsg::Close => break,
                _ => {}
            }
        }

        Ok(output)
    }

    /// Runs `command` and fails with its error output unless it succeeds.
    pub async fn run(&self, command: &str, stdin: Option<&[u8]>) -> SshResult<String> {
        let output = self.exec(command, stdin).await?;
        if output.ok() {
            Ok(output.text())
        } else {
            Err(SshError::other(format!("The server couldn't run a step ({}): {}", command, output.error_text())))
        }
    }

    pub async fn close(&self) {
        let _ = self.handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
    }
}

/// Forwards `127.0.0.1:<local>` to the server's `127.0.0.1:<remote>`
/// through the session, until the returned task is aborted.
pub async fn open_tunnel(handle: Arc<Handle<Client>>, remote_port: u16) -> SshResult<(u16, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| SshError::other(format!("Couldn't open the local tunnel: {}", error)))?;
    let local_port = listener.local_addr().map_err(|error| SshError::other(error.to_string()))?.port();

    let task = tokio::spawn(async move {
        while let Ok((mut socket, peer)) = listener.accept().await {
            let handle = handle.clone();

            tokio::spawn(async move {
                let channel = handle
                    .channel_open_direct_tcpip("127.0.0.1", remote_port as u32, peer.ip().to_string(), peer.port() as u32)
                    .await;

                if let Ok(channel) = channel {
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                }
            });
        }
    });

    Ok((local_port, task))
}

/// The live connection to the configured server.
#[derive(Default)]
pub struct SshState {
    pub(crate) current: Mutex<Option<Live>>,
}

pub struct Live {
    pub session: Session,
    pub tunnel_port: u16,
    pub tunnel: tokio::task::JoinHandle<()>,
}

impl Live {
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.tunnel_port)
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.tunnel.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against a real SSH account (e.g. over Tailscale):
    /// MUSIC_TEST_SSH_HOST=host MUSIC_TEST_SSH_USER=me MUSIC_TEST_SSH_PASSWORD=...
    /// cargo test -p music-player -- --ignored live_ssh
    /// The password may be empty. Leaves the account as it found it.
    #[test]
    #[ignore]
    fn live_ssh_sign_in_key_and_revoke() {
        let target = Target {
            host: std::env::var("MUSIC_TEST_SSH_HOST").expect("MUSIC_TEST_SSH_HOST"),
            port: std::env::var("MUSIC_TEST_SSH_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(22),
            user: std::env::var("MUSIC_TEST_SSH_USER").expect("MUSIC_TEST_SSH_USER"),
        };
        let password = std::env::var("MUSIC_TEST_SSH_PASSWORD").ok();

        tauri::async_runtime::block_on(async {
            // A server this computer doesn't know is shown for checking first.
            let expected = match connect(&target, None, None, false, password.as_deref()).await {
                Err(SshError::ConfirmHostKey { fingerprint, .. }) => Some(fingerprint),
                Ok(session) => {
                    // Already in ~/.ssh/known_hosts.
                    let key = session.host_key.clone();
                    session.close().await;
                    Some(key)
                }
                Err(other) => panic!("{:?}", other),
            };
            let session = connect(&target, expected, None, false, password.as_deref()).await.unwrap();
            println!("signed in with {:?}; host key {}", session.sign_in, session.host_key);
            assert_eq!(session.run("echo hello", None).await.unwrap(), "hello");
            assert_eq!(session.run("cat", Some(b"via stdin")).await.unwrap(), "via stdin");

            // A wrong remembered identity is refused.
            let wrong = connect(&target, Some("SHA256:not-it".into()), None, false, password.as_deref()).await;
            assert!(matches!(wrong, Err(SshError::HostKeyChanged { .. })));

            let key = new_device_key("music-app live-test").unwrap();
            let line = authorized_line(&key).unwrap();
            session.authorize_key(&line).await.unwrap();
            session.authorize_key(&line).await.unwrap();
            let count = session.run(&format!("grep -cxF -- '{}' ~/.ssh/authorized_keys", line), None).await.unwrap();
            assert_eq!(count, "1", "added once");

            // The key alone signs in (when the server accepts keys).
            if session.sign_in != SignIn::None {
                let by_key = connect(&target, Some(session.host_key.clone()), Some(&key), false, None).await.unwrap();
                assert_eq!(by_key.sign_in, SignIn::DeviceKey);
                by_key.close().await;
            }

            session.revoke_key(&line).await.unwrap();
            let gone = session.exec(&format!("grep -qxF -- '{}' ~/.ssh/authorized_keys", line), None).await.unwrap();
            assert!(!gone.ok(), "revoked");
            session.close().await;
        });
    }

    #[test]
    fn known_hosts_decide_whether_to_ask() {
        let dir = std::env::temp_dir().join(format!("known-hosts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("known_hosts");

        let key = new_device_key("").unwrap();
        let other = new_device_key("").unwrap();
        let line = |host: &str, key: &PrivateKey| format!("{} {}\n", host, authorized_line(key).unwrap().trim());
        std::fs::write(
            &file,
            format!("# comment\n{}{}", line("box.tail1234.ts.net", &key), line("[elsewhere]:2222", &other)),
        )
        .unwrap();

        let target = |host: &str, port: u16| Target { host: host.into(), port, user: "me".into() };
        let check = |t: &Target, k: &PrivateKey| known_host(t, k.public_key(), Some(&file));

        assert_eq!(check(&target("box.tail1234.ts.net", 22), &key), KnownHost::Trusted);
        assert!(matches!(check(&target("box.tail1234.ts.net", 22), &other), KnownHost::Changed(_)));
        assert_eq!(check(&target("box.tail1234.ts.net", 2200), &key), KnownHost::Unknown, "another port is another host");
        assert_eq!(check(&target("elsewhere", 2222), &other), KnownHost::Trusted);
        assert_eq!(check(&target("new-host", 22), &key), KnownHost::Unknown);
        assert_eq!(
            known_host(&target("x", 22), key.public_key(), Some(&dir.join("missing"))),
            KnownHost::Unknown
        );

        let error = serde_json::to_value(confirm_host_key(&target("new-host", 22), key.public_key())).unwrap();
        assert_eq!(error["kind"], "confirmHostKey");
        assert_eq!(error["fingerprint"], fingerprint(key.public_key()).as_str());
        assert_eq!(error["algorithm"], "ssh-ed25519");
        assert!(error["message"].as_str().unwrap().contains("ssh_host_ed25519_key.pub"));

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn auth_errors_reach_the_frontend_in_its_shape() {
        let error = SshError::AuthFailed {
            message: "m".into(),
            methods: vec!["publickey".into()],
            public_key: Some("ssh-ed25519 AAAA music-app".into()),
        };
        let json = serde_json::to_value(&error).unwrap();
        assert_eq!(json["kind"], "authFailed");
        assert_eq!(json["publicKey"], "ssh-ed25519 AAAA music-app");
    }

    #[test]
    fn device_keys_round_trip_and_make_authorized_lines() {
        let key = new_device_key("music-app test").unwrap();
        let pem = encode_key(&key).unwrap();
        let back = decode_key(&pem).unwrap();
        assert_eq!(fingerprint(key.public_key()), fingerprint(back.public_key()));

        let line = authorized_line(&key).unwrap();
        assert!(line.starts_with("ssh-ed25519 "), "{}", line);
        assert!(line.ends_with("music-app test"), "{}", line);

        // Two devices never share a key.
        assert_ne!(fingerprint(new_device_key("a").unwrap().public_key()), fingerprint(key.public_key()));
    }
}
