//! Installing and running the server program on the user's account, over
//! an SSH session. Everything lives in `~/.music-server`:
//!
//! ```text
//! ~/.music-server/
//!   bin/music-server         the program (uploaded by the app)
//!   bin/music-server.blake3  its hash, to tell when an upgrade is due
//!   server.toml              listens on 127.0.0.1 only (reached through SSH)
//!   data/                    database, yt-dlp, artwork, trash
//!   library/                 the music
//! ```
//!
//! Values reach shell commands through stdin, never inside the command
//! text, so nothing needs quoting.

use std::collections::HashSet;

use serde::Deserialize;

use super::{Session, SshError, SshResult, KEY_COMMENT_PREFIX};

const DIR: &str = "\"$HOME/.music-server\"";
const PROGRAM: &str = "\"$HOME/.music-server/bin/music-server\"";
const CONFIG: &str = "\"$HOME/.music-server/server.toml\"";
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

pub fn config_text(port: u16, name: &str) -> String {
    let name = name.replace(['"', '\\', '\n'], " ");
    format!(
        "# Written by the music app, which installed this server over SSH.\n\
         # It listens only on this machine; devices reach it through SSH.\n\
         listen = \"127.0.0.1:{}\"\n\
         data_dir = \"data\"\n\
         library_dir = \"library\"\n\
         name = \"{}\"\n",
        port,
        name.trim()
    )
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
        self.run(
            "mkdir -p \"$HOME/.music-server/bin\" \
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

    /// Installs, upgrades or just starts the server, so it runs the
    /// program this app carries. Returns the port it listens on and what
    /// happened.
    pub async fn ensure_server(&self, program: Option<(&[u8], &str)>) -> SshResult<Ready> {
        self.check_platform().await?;

        match self.installed().await? {
            None => {
                let (bytes, hash) = program.ok_or_else(|| SshError::other(MISSING_PROGRAM))?;
                let port = self.free_port().await?;
                let name = self.run("hostname", None).await.unwrap_or_else(|_| "Music server".into());

                self.run(&format!("mkdir -p {} && cat > {}", DIR, CONFIG), Some(config_text(port, &name).as_bytes())).await?;
                self.upload_program(bytes, hash).await?;
                self.service("install").await?;

                Ok(Ready { port, installed: true, upgraded: false })
            }
            Some(installed) => {
                let outdated = program.filter(|(_, hash)| installed.hash.as_deref() != Some(*hash));

                if let Some((bytes, hash)) = outdated {
                    self.upload_program(bytes, hash).await?;
                    // install restarts it, and refreshes the unit's paths.
                    self.service("install").await?;
                    Ok(Ready { port: installed.port, installed: false, upgraded: true })
                } else {
                    self.service("start").await?;
                    Ok(Ready { port: installed.port, installed: false, upgraded: false })
                }
            }
        }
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
                "[ -f ~/.ssh/authorized_keys ] || exit 0; \
                 grep -v -- ' {}' ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.music-app; \
                 chmod 600 ~/.ssh/authorized_keys.music-app && mv -f ~/.ssh/authorized_keys.music-app ~/.ssh/authorized_keys",
                KEY_COMMENT_PREFIX
            ),
            None,
        )
        .await
        .map(|_| ())
    }
}

pub const MISSING_PROGRAM: &str =
    "This build of the app doesn't include the server program, so it can't set up a server. (Developers: run `pnpm build:server-linux`.)";

#[derive(Debug, Clone, Copy)]
pub struct Ready {
    pub port: u16,
    pub installed: bool,
    pub upgraded: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_round_trips_its_port() {
        let config = config_text(41234, "box \"one\"");
        assert_eq!(port_from_config(&config), Some(41234));
        assert!(config.contains("listen = \"127.0.0.1:41234\""));
        assert!(config.contains("library_dir = \"library\""));
        assert!(config.contains("name = \"box  one\""), "quotes become spaces, ends trimmed");
        assert_eq!(port_from_config("data_dir = \"x\""), None);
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
