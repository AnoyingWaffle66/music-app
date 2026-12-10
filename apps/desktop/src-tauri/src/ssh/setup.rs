//! Installing and running the server program on the user's account, over
//! an SSH session. The server lives in `~/.music-server`; the music lives
//! in a folder the user picks while setting up (`~/Music` by default), so
//! it can be on another disk:
//!
//! ```text
//! ~/.music-server/
//!   bin/music-server         the program (uploaded by the app)
//!   bin/music-server.blake3  its hash, to tell when an upgrade is due
//!   server.toml              listens on 127.0.0.1 only (reached through SSH);
//!                            library_dir names the music folder
//!   data/                    database, yt-dlp, artwork, trash
//! ```
//!
//! Values reach shell commands through stdin, never inside the command
//! text, so nothing needs quoting.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::{Session, SshError, SshResult, KEY_COMMENT_PREFIX};

const DIR: &str = "\"$HOME/.music-server\"";
const PROGRAM: &str = "\"$HOME/.music-server/bin/music-server\"";
const CONFIG: &str = "\"$HOME/.music-server/server.toml\"";
/// The music folder offered while setting up, under the account's home.
const DEFAULT_LIBRARY: &str = "Music";
const PORTS: std::ops::Range<u16> = 40_000..60_000;

/// What's on the server already.
#[derive(Debug)]
pub struct Installed {
    pub port: u16,
    /// Hash of the program, as uploaded.
    pub hash: Option<String>,
}

/// The port in `listen = "127.0.0.1:<port>"`.
pub fn port_from_config(config: &str) -> Option<u16> {
    config
        .lines()
        .find(|line| line.trim_start().starts_with("listen"))
        .and_then(|line| line.rsplit(':').next())
        .and_then(|port| port.trim().trim_matches('"').parse().ok())
}

/// `value` as a TOML basic string. Control characters are refused earlier
/// (see `check_library_input`).
fn toml_string(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

fn library_line(library_dir: &str) -> String {
    format!("library_dir = {}", toml_string(library_dir))
}

pub fn config_text(port: u16, name: &str, library_dir: &str) -> String {
    let name = name.replace(['"', '\\', '\n'], " ");
    format!(
        "# Written by the music app, which installed this server over SSH.\n\
         # It listens only on this machine; devices reach it through SSH.\n\
         listen = \"127.0.0.1:{}\"\n\
         data_dir = \"data\"\n\
         {}\n\
         name = \"{}\"\n",
        port,
        library_line(library_dir),
        name.trim()
    )
}

/// `config` with its `library_dir` set to `library_dir` (added if missing).
pub fn with_library_dir(config: &str, library_dir: &str) -> String {
    let line = library_line(library_dir);
    let mut found = false;
    let mut lines: Vec<String> = config
        .lines()
        .map(|existing| {
            let key = existing.trim_start();
            if !found && key.starts_with("library_dir") && key["library_dir".len()..].trim_start().starts_with('=') {
                found = true;
                line.clone()
            } else {
                existing.to_string()
            }
        })
        .collect();

    if !found {
        // Before any [table], so it stays a top-level key.
        let at = lines.iter().position(|l| l.trim_start().starts_with('[')).unwrap_or(lines.len());
        lines.insert(at, line);
    }

    lines.join("\n") + "\n"
}

/// Refuses what can't be a folder path before anything runs on the server.
fn check_library_input(path: &str) -> SshResult<&str> {
    let path = path.trim();

    if path.is_empty() {
        return Err(SshError::other("Enter the folder for the music."));
    }
    if path.chars().any(char::is_control) {
        return Err(SshError::other("The folder's path can't contain line breaks or control characters."));
    }

    Ok(path)
}

/// Whether `a` and `b` (absolute, resolved) are the same folder or one is
/// inside the other.
fn overlaps(a: &str, b: &str) -> bool {
    let inside = |inner: &str, outer: &str| {
        let outer = outer.trim_end_matches('/');
        inner == outer || inner.starts_with(&format!("{}/", outer)) || outer.is_empty()
    };
    inside(a, b) || inside(b, a)
}

/// Checks the library folder (read from stdin, `~` expanded) on the server,
/// creating it. Exits 3 if it isn't absolute, 4 if it can't be created, 5 if
/// it isn't writable; else prints the path, its resolved form and the
/// resolved home folder, one per line.
const PREPARE_LIBRARY: &str = r#"IFS= read -r dir
case "$dir" in
  "~") dir="$HOME" ;;
  "~/"*) dir="$HOME/${dir#"~/"}" ;;
esac
case "$dir" in /*) ;; *) exit 3 ;; esac
mkdir -p -- "$dir" 2>/dev/null || exit 4
[ -d "$dir" ] && [ -w "$dir" ] || exit 5
printf '%s
' "$dir"
(cd -- "$dir" && pwd -P)
(cd -- "$HOME" && pwd -P)"#;

/// A library folder the server can use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LibraryDir {
    /// As written to `server.toml`: absolute, `~` expanded, links kept.
    pub path: String,
}

/// Ports something listens on, from `/proc/net/tcp{,6}`.
pub fn listening_ports(proc_net_tcp: &str) -> HashSet<u16> {
    proc_net_tcp
        .lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            // sl local_address rem_address st ...; st 0A is LISTEN.
            (fields.len() > 3 && fields[3] == "0A")
                .then(|| fields[1].rsplit(':').next())
                .flatten()
                .and_then(|hex| u16::from_str_radix(hex, 16).ok())
        })
        .collect()
}

fn pick_port(taken: &HashSet<u16>) -> SshResult<u16> {
    let mut bytes = [0u8; 2];
    getrandom::fill(&mut bytes).map_err(|error| SshError::other(error.to_string()))?;
    let span = PORTS.end - PORTS.start;
    let start = u16::from_le_bytes(bytes) % span;

    (0..span)
        .map(|offset| PORTS.start + (start + offset) % span)
        .find(|port| !taken.contains(port))
        .ok_or_else(|| SshError::other("No free port on the server."))
}

impl Session {
    /// The server must be Linux on x86_64 (the program the app carries).
    pub async fn check_platform(&self) -> SshResult<()> {
        let platform = self.run("uname -sm", None).await?;

        if platform.trim() != "Linux x86_64" {
            return Err(SshError::Unsupported {
                message: format!(
                    "This server runs {}. The app can set up servers running Linux on x86_64 (Intel/AMD).",
                    platform.trim()
                ),
            });
        }

        Ok(())
    }

    pub async fn installed(&self) -> SshResult<Option<Installed>> {
        let config = self.exec(&format!("cat {}", CONFIG), None).await?;
        if !config.ok() {
            return Ok(None);
        }

        let Some(port) = port_from_config(&config.text()) else {
            return Ok(None);
        };

        let hash = self
            .exec("cat \"$HOME/.music-server/bin/music-server.blake3\"", None)
            .await?;
        let hash = hash.ok().then(|| hash.text()).filter(|hash| !hash.is_empty());

        Ok(Some(Installed { port, hash }))
    }

    async fn free_port(&self) -> SshResult<u16> {
        let tables = self.exec("cat /proc/net/tcp /proc/net/tcp6", None).await?;
        pick_port(&listening_ports(&String::from_utf8_lossy(&tables.stdout)))
    }

    async fn upload_program(&self, program: &[u8], hash: &str) -> SshResult<()> {
        // Replaced with a rename: a running server keeps its old file.
        // The folder is this account's alone (its data has the database and
        // the Spotify login); also tightens installs made before that.
        self.run(
            "mkdir -p \"$HOME/.music-server/bin\" \
             && chmod 700 \"$HOME/.music-server\" \
             && cat > \"$HOME/.music-server/bin/music-server.part\" \
             && chmod 755 \"$HOME/.music-server/bin/music-server.part\" \
             && mv -f \"$HOME/.music-server/bin/music-server.part\" \"$HOME/.music-server/bin/music-server\"",
            Some(program),
        )
        .await?;
        self.run("cat > \"$HOME/.music-server/bin/music-server.blake3\"", Some(hash.as_bytes())).await?;
        Ok(())
    }

    async fn service(&self, action: &str) -> SshResult<String> {
        self.run(&format!("{} service {} --config {}", PROGRAM, action, CONFIG), None).await
    }

    /// Starts the installed server (nothing happens if it runs already).
    pub async fn start_server(&self) -> SshResult<()> {
        self.service("start").await.map(|_| ())
    }

    /// Installs, updates or just starts the server, so it runs the
    /// program this app carries. Returns the port it listens on and what
    /// happened.
    ///
    /// A new install puts the music in `library_dir`. Without one, `ask`
    /// makes it stop (before changing anything) with
    /// [`SshError::NeedsLibraryDir`], so the user can choose; otherwise it
    /// uses the suggested folder.
    ///
    /// `step` hears "installing" or "updating" only when that happens; a
    /// server that's already up to date takes neither.
    pub async fn ensure_server(
        &self,
        program: Option<(&[u8], &str)>,
        library_dir: Option<&str>,
        ask: bool,
        step: impl Fn(&str),
    ) -> SshResult<Ready> {
        self.check_platform().await?;

        match self.installed().await? {
            None => {
                let (bytes, hash) = program.ok_or_else(|| SshError::other(MISSING_PROGRAM))?;

                let library = match library_dir {
                    Some(dir) => self.prepare_library(dir).await?,
                    None if ask => {
                        return Err(SshError::NeedsLibraryDir {
                            message: "Choose where the server keeps the music.".into(),
                            suggested: self.suggested_library().await?,
                        })
                    }
                    None => self.prepare_library(&format!("~/{}", DEFAULT_LIBRARY)).await?,
                };

                step("installing");
                let port = self.free_port().await?;
                let name = self.run("hostname", None).await.unwrap_or_else(|_| "Music server".into());

                self.run(
                    &format!("umask 077; mkdir -p {} && chmod 700 {} && cat > {}", DIR, DIR, CONFIG),
                    Some(config_text(port, &name, &library.path).as_bytes()),
                )
                .await?;
                self.upload_program(bytes, hash).await?;
                self.service("install").await?;

                Ok(Ready { port, installed: true, updated: None, newer_server: None, start_if_down: false })
            }
            Some(installed) => {
                let changed = program.filter(|(_, hash)| installed.hash.as_deref() != Some(*hash));
                let running = match changed {
                    Some(_) => self.program_version().await,
                    None => None,
                };
                let carried = changed.and_then(|(bytes, _)| version_in_program(bytes));

                match (changed, update_decision(carried.as_deref(), running.as_deref())) {
                    (Some((bytes, hash)), Decision::Update) => {
                        step("updating");
                        self.upload_program(bytes, hash).await?;
                        // install restarts it, and refreshes the unit's paths.
                        self.service("install").await?;
                        let to = self.program_version().await;

                        Ok(Ready {
                            port: installed.port,
                            installed: false,
                            updated: Some(Update { from: running, to }),
                            newer_server: None,
                            start_if_down: false,
                        })
                    }
                    (_, decision) => {
                        // Not started here: the caller checks first whether
                        // it answers. Starting one that runs already can fail
                        // for no good reason (`systemctl --user` can't always
                        // reach the user's systemd from an SSH session).
                        let newer_server = (decision == Decision::KeepNewer).then_some(running).flatten();
                        Ok(Ready { port: installed.port, installed: false, updated: None, newer_server, start_if_down: true })
                    }
                }
            }
        }
    }

    /// The installed program's version, from `music-server --version`.
    async fn program_version(&self) -> Option<String> {
        let output = self.exec(&format!("{} --version", PROGRAM), None).await.ok()?;
        output.ok().then(|| version_from_output(&output.text())).flatten()
    }

    /// The folder offered for the music: `~/Music`, spelled out.
    async fn suggested_library(&self) -> SshResult<String> {
        let home = self.run("printf '%s' \"$HOME\"", None).await?;
        Ok(format!("{}/{}", home.trim_end_matches('/'), DEFAULT_LIBRARY))
    }

    /// Makes sure `dir` can hold the music: an absolute path (or `~/…`),
    /// created if missing, writable by this account, and apart from the
    /// server's own data.
    pub async fn prepare_library(&self, dir: &str) -> SshResult<LibraryDir> {
        let dir = check_library_input(dir)?;
        let output = self.exec(PREPARE_LIBRARY, Some(format!("{}\n", dir).as_bytes())).await?;
        let user = &self.target.user;

        match output.status {
            Some(0) => {}
            Some(3) => {
                return Err(SshError::other(format!(
                    "\"{}\" isn't a full path. Start it with / (or ~/ for your home folder).",
                    dir
                )))
            }
            Some(4) => {
                return Err(SshError::other(format!(
                    "Your account ({user}) can't create {dir} on the server. Create it there and let {user} write to it, \
                     for example: sudo mkdir -p {dir} && sudo chown {user} {dir}"
                )))
            }
            Some(5) => {
                return Err(SshError::other(format!(
                    "Your account ({user}) can't write to {dir} on the server. Let it, for example: sudo chown {user} {dir}"
                )))
            }
            _ => {
                return Err(SshError::other(format!(
                    "Couldn't check the folder {} on the server: {}",
                    dir,
                    output.error_text()
                )))
            }
        }

        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        let mut lines = text.lines();
        let (Some(path), Some(resolved), Some(home)) = (lines.next(), lines.next(), lines.next()) else {
            return Err(SshError::other("The server gave an unexpected answer about the folder."));
        };

        let data = format!("{}/.music-server/data", home.trim_end_matches('/'));
        if overlaps(resolved, &data) {
            return Err(SshError::other(format!(
                "{} can't hold the music: it's the server's data folder ({}), or inside it or around it.",
                dir, data
            )));
        }

        Ok(LibraryDir { path: path.to_string() })
    }

    /// Moves the music to `dir` (what's in the old folder stays there) and
    /// restarts the server, which then scans the new folder.
    pub async fn set_library_dir(&self, dir: &str) -> SshResult<LibraryDir> {
        let library = self.prepare_library(dir).await?;
        let config = self.run(&format!("cat {}", CONFIG), None).await?;
        let updated = with_library_dir(&config, &library.path);

        self.run(
            "cat > \"$HOME/.music-server/server.toml.part\" \
             && mv -f \"$HOME/.music-server/server.toml.part\" \"$HOME/.music-server/server.toml\"",
            Some(updated.as_bytes()),
        )
        .await?;
        self.service("install").await?;

        Ok(library)
    }

    /// Restarts the server (e.g. once its music drive is back).
    pub async fn restart_server(&self) -> SshResult<()> {
        self.service("install").await.map(|_| ())
    }

    /// A one-time code for this device to pair with.
    pub async fn pairing_code(&self) -> SshResult<String> {
        #[derive(Deserialize)]
        struct Code {
            code: String,
        }

        let json = self.run(&format!("{} pairing-code --json --config {}", PROGRAM, CONFIG), None).await?;
        serde_json::from_str::<Code>(&json)
            .map(|code| code.code)
            .map_err(|_| SshError::other(format!("The server gave an unexpected pairing answer: {}", json)))
    }

    /// Lets `line` (a public key) sign in to this account.
    pub async fn authorize_key(&self, line: &str) -> SshResult<()> {
        self.run(
            "IFS= read -r line; umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys \
             && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys \
             && (grep -qxF -- \"$line\" ~/.ssh/authorized_keys || printf '%s\\n' \"$line\" >> ~/.ssh/authorized_keys)",
            Some(format!("{}\n", line).as_bytes()),
        )
        .await
        .map(|_| ())
    }

    /// Stops `line` from signing in (this device leaving).
    pub async fn revoke_key(&self, line: &str) -> SshResult<()> {
        self.run(
            "IFS= read -r line; [ -f ~/.ssh/authorized_keys ] || exit 0; \
             grep -vxF -- \"$line\" ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.music-app; \
             chmod 600 ~/.ssh/authorized_keys.music-app && mv -f ~/.ssh/authorized_keys.music-app ~/.ssh/authorized_keys",
            Some(format!("{}\n", line).as_bytes()),
        )
        .await
        .map(|_| ())
    }

    /// Removes the server and everything it keeps (music included), and
    /// every device key this app added.
    pub async fn wipe(&self) -> SshResult<()> {
        let _ = self.exec(&format!("{} service uninstall --config {}", PROGRAM, CONFIG), None).await?;
        self.run(&format!("rm -rf {}", DIR), None).await?;
        self.run(
            &format!(
                "[ -f ~/.ssh/authorized_keys ] || exit 0; umask 077; \
                 grep -vE -- '{}' ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.music-app; \
                 chmod 600 ~/.ssh/authorized_keys.music-app && mv -f ~/.ssh/authorized_keys.music-app ~/.ssh/authorized_keys",
                app_key_pattern()
            ),
            None,
        )
        .await
        .map(|_| ())
    }
}

/// An extended regex for exactly the `authorized_keys` lines this app writes
/// (desktop and phone alike): `ssh-ed25519 <key> music-app[ <device name>]`.
/// A key of the user's own that merely mentions the marker doesn't match.
fn app_key_pattern() -> String {
    format!("^ssh-ed25519 [A-Za-z0-9+/]+=* {}( |$)", KEY_COMMENT_PREFIX)
}

pub const MISSING_PROGRAM: &str =
    "This build of the app doesn't include the server program, so it can't set up a server. (Developers: run `pnpm build:server-linux`.)";

#[derive(Debug, Clone)]
pub struct Ready {
    pub port: u16,
    pub installed: bool,
    /// The installed server was replaced with the program this app carries.
    pub updated: Option<Update>,
    /// The server runs a newer version than this app carries (kept as it
    /// is: this app is the one to update).
    pub newer_server: Option<String>,
    /// Installed and left as it is, so it may already be running: start it
    /// (with [`Session::start_server`]) only if it doesn't answer.
    pub start_if_down: bool,
}

/// What to do with a server whose program isn't the one this app carries.
#[derive(Debug, PartialEq, Eq)]
enum Decision {
    /// Replace it with this app's: it's older (or can't say what it is).
    Update,
    /// Leave it: it's the same version (another build of it), or this
    /// app can't tell which version it carries.
    Keep,
    /// Leave it: it's newer than this app's. Never downgraded.
    KeepNewer,
}

fn update_decision(carried: Option<&str>, running: Option<&str>) -> Decision {
    match (carried.and_then(parse_version), running.and_then(parse_version)) {
        (Some(carried), Some(running)) if carried > running => Decision::Update,
        (Some(carried), Some(running)) if carried < running => Decision::KeepNewer,
        (Some(_), Some(_)) => Decision::Keep,
        // It doesn't answer `--version` (broken, or very old): replace it.
        (Some(_), None) => Decision::Update,
        (None, _) => Decision::Keep,
    }
}

/// "0.11.0" → (0, 11, 0). Anything after the numbers ("-beta") is ignored.
fn parse_version(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.trim().split(|c: char| !c.is_ascii_digit()).map(str::parse::<u64>);
    Some((parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?))
}

/// The version a server program file says it is: its "music-server X.Y.Z"
/// text (see the server's `PROGRAM_VERSION`).
fn version_in_program(bytes: &[u8]) -> Option<String> {
    const MARK: &[u8] = b"music-server ";
    let mut from = 0;
    while let Some(at) = bytes[from..].windows(MARK.len()).position(|window| window == MARK) {
        let start = from + at + MARK.len();
        // Exactly three numbers with dots between ("0.11.0").
        let mut end = start;
        let mut numbers = 0;
        while numbers < 3 {
            let digits = bytes[end..].iter().take_while(|b| b.is_ascii_digit()).count();
            if digits == 0 {
                break;
            }
            end += digits;
            numbers += 1;
            if numbers < 3 {
                if bytes.get(end) != Some(&b'.') {
                    break;
                }
                end += 1;
            }
        }
        if numbers == 3 {
            return Some(String::from_utf8_lossy(&bytes[start..end]).into_owned());
        }
        from = start;
    }
    None
}

/// The versions before and after an update, where the program told them.
#[derive(Debug, Clone, Serialize)]
pub struct Update {
    pub from: Option<String>,
    pub to: Option<String>,
}

/// The version in `music-server --version`'s answer ("music-server 0.8.1").
fn version_from_output(output: &str) -> Option<String> {
    let version = output.trim().rsplit(' ').next()?;
    version.starts_with(|c: char| c.is_ascii_digit()).then(|| version.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_round_trips_its_port() {
        let config = config_text(41234, "box \"one\"", "/mnt/my \"music\"\\x");
        assert_eq!(port_from_config(&config), Some(41234));
        assert!(config.contains("listen = \"127.0.0.1:41234\""));
        assert!(config.contains(r#"library_dir = "/mnt/my \"music\"\\x""#), "{}", config);
        assert!(config.contains("name = \"box  one\""), "quotes become spaces, ends trimmed");
        assert_eq!(port_from_config("data_dir = \"x\""), None);
    }

    #[test]
    fn library_dir_is_replaced_or_added() {
        let config = config_text(41234, "box", "library");
        let moved = with_library_dir(&config, "/mnt/music");
        assert!(moved.contains("library_dir = \"/mnt/music\"\n"));
        assert!(!moved.contains("\"library\""));
        assert_eq!(port_from_config(&moved), Some(41234));

        let added = with_library_dir("listen = \"127.0.0.1:1\"\n[spotify]\nx = 1\n", "/mnt/music");
        assert_eq!(added, "listen = \"127.0.0.1:1\"\nlibrary_dir = \"/mnt/music\"\n[spotify]\nx = 1\n");

        let tricky = with_library_dir("library_dir_old = \"a\"\n", "/m");
        assert!(tricky.contains("library_dir_old = \"a\""), "only the exact key is replaced");
        assert!(tricky.contains("library_dir = \"/m\""));
    }

    #[test]
    fn library_must_stay_apart_from_the_data_folder() {
        let data = "/home/u/.music-server/data";
        assert!(overlaps("/home/u/.music-server/data", data));
        assert!(overlaps("/home/u/.music-server/data/x", data));
        assert!(overlaps("/home/u", data), "containing it is refused too");
        assert!(overlaps("/", data));
        assert!(!overlaps("/home/u/.music-server/library", data));
        assert!(!overlaps("/home/u/.music-server/data2", data));
        assert!(!overlaps("/mnt/music", data));
    }

    #[test]
    fn never_downgrades_the_server() {
        assert_eq!(update_decision(Some("0.11.0"), Some("0.10.2")), Decision::Update);
        assert_eq!(update_decision(Some("0.10.0"), Some("0.9.9")), Decision::Update, "compared as numbers");
        assert_eq!(update_decision(Some("0.1.0"), Some("0.11.0")), Decision::KeepNewer);
        assert_eq!(update_decision(Some("0.11.0"), Some("0.11.0")), Decision::Keep);
        assert_eq!(update_decision(Some("0.11.0"), None), Decision::Update, "a server that can't say is replaced");
        assert_eq!(update_decision(None, Some("0.11.0")), Decision::Keep);
        assert_eq!(update_decision(None, None), Decision::Keep);
    }

    #[test]
    fn reads_the_version_a_program_carries() {
        let program = b"\x7fELF...music-server {} \"{}\"...music-server 0.11.0...".to_vec();
        assert_eq!(version_in_program(&program).as_deref(), Some("0.11.0"));
        assert_eq!(version_in_program(b"no version here"), None);
    }

    #[test]
    fn reads_the_version() {
        assert_eq!(version_from_output("music-server 0.8.1
").as_deref(), Some("0.8.1"));
        assert_eq!(version_from_output("bash: music-server: not found"), None);
        assert_eq!(version_from_output(""), None);
    }

    /// Runs the wipe's pattern through a real `grep -vE`, as the server
    /// does. Skipped where there's no grep.
    #[test]
    fn wiping_removes_only_the_apps_own_keys() {
        use std::io::Write;

        let ours = [
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB+/x= music-app Josh PC",
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBx music-app",
        ];
        let theirs = [
            "ssh-ed25519 AAAAC3Nza josh@laptop music-app backup",
            "ssh-ed25519 AAAAC3Nza music-apps",
            "ssh-rsa AAAAB3Nza music-app",
            "command=\"x\" ssh-ed25519 AAAAC3Nza music-app",
        ];

        let child = std::process::Command::new("grep")
            .args(["-vE", "--", &app_key_pattern()])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn();
        let Ok(mut child) = child else {
            eprintln!("no grep here; skipped");
            return;
        };

        let input: String = ours.iter().chain(theirs.iter()).map(|line| format!("{}\n", line)).collect();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let kept = String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap();

        assert_eq!(kept.lines().collect::<Vec<_>>(), theirs);
    }

    #[test]
    fn library_input_is_checked() {
        assert!(check_library_input("  ").is_err());
        assert!(check_library_input("/a\nb").is_err());
        assert_eq!(check_library_input(" /mnt/music ").unwrap(), "/mnt/music");
    }

    #[test]
    fn finds_listening_ports_and_avoids_them() {
        let table = "  sl  local_address rem_address   st tx_queue rx_queue\n\
                       0: 0100007F:A028 00000000:0000 0A 00000000:00000000\n\
                       1: 0100007F:A029 0100007F:1F90 01 00000000:00000000\n";
        let taken = listening_ports(table);
        assert!(taken.contains(&0xA028));
        assert!(!taken.contains(&0xA029), "established connections aren't listeners");

        let everything_but_one: HashSet<u16> = PORTS.filter(|&port| port != 45_000).collect();
        assert_eq!(pick_port(&everything_but_one).unwrap(), 45_000);
    }
}
