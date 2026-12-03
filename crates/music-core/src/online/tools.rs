//! App-managed yt-dlp.
//!
//! Distro packages of yt-dlp lag months behind, and YouTube changes often
//! enough that an old build stops working. So the app downloads the official
//! standalone binary into `<app data>/bin/`, verifies it against the release's
//! published SHA-256 sums, and runs `yt-dlp -U` at most once a day.
//!
//! yt-dlp also needs a JavaScript runtime for YouTube. Deno is its default;
//! Node or Bun work when passed explicitly. ffmpeg is optional (yt-dlp uses
//! it from PATH when present to tidy the m4a container).

use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, SystemTime},
};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::{process::Command, sync::Mutex};

use super::OnlineError;
use crate::storage::atomic_write;

const RELEASE_BASE: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
const UPDATE_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const UPDATE_MARKER: &str = "yt-dlp.last-update";

#[cfg(target_os = "windows")]
const RELEASE_ASSET: &str = "yt-dlp.exe";
#[cfg(target_os = "macos")]
const RELEASE_ASSET: &str = "yt-dlp_macos";
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const RELEASE_ASSET: &str = "yt-dlp_linux";
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const RELEASE_ASSET: &str = "yt-dlp_linux_aarch64";
// The phone runs the zipimport build through its own Python (see
// `Tools::external`) and installs it itself; this is never downloaded.
#[cfg(target_os = "android")]
const RELEASE_ASSET: &str = "yt-dlp";

#[cfg(windows)]
const EXE_SUFFIX: &str = ".exe";
#[cfg(not(windows))]
const EXE_SUFFIX: &str = "";

/// Resolved tool locations, ready to build yt-dlp commands from.
#[derive(Debug, Clone, Default)]
pub struct ToolPaths {
    /// The program to start: yt-dlp itself, or (on the phone) the Python
    /// that runs it.
    pub ytdlp: PathBuf,
    /// Arguments before yt-dlp's own: on the phone, the yt-dlp script and
    /// the options its bundle needs (ffmpeg location, no cache folder).
    pub prefix_args: Vec<String>,
    /// Environment for the program (the phone's Python needs its home and
    /// libraries).
    pub env: Vec<(String, String)>,
    /// Extra yt-dlp arguments selecting a JS runtime other than its default.
    pub js_runtime_args: Vec<String>,
}

impl ToolPaths {
    /// A yt-dlp command with the JS runtime selected and, on Windows, no
    /// console window. The child is killed if its handle is dropped, so
    /// cancelled jobs and app exit don't leave orphans.
    pub fn ytdlp_command(&self) -> Command {
        let mut command = Command::new(&self.ytdlp);
        command
            .args(&self.prefix_args)
            .envs(self.env.iter().map(|(key, value)| (key, value)))
            .args(&self.js_runtime_args)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        hide_console(&mut command);
        command
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsStatus {
    pub ytdlp_installed: bool,
    pub ytdlp_version: Option<String>,
    /// "deno", "node" or "bun"; `None` means some YouTube videos will fail.
    pub js_runtime: Option<String>,
    pub ffmpeg: bool,
}

pub struct Tools {
    bin_dir: PathBuf,
    http: reqwest::Client,
    ready: Mutex<Option<ToolPaths>>,
    /// Update yt-dlp (at most daily) before downloading.
    auto_update: std::sync::atomic::AtomicBool,
    /// Set when the app installs and updates yt-dlp itself (the phone).
    external: Option<ToolPaths>,
}

impl Tools {
    pub fn new(bin_dir: PathBuf) -> Result<Self, OnlineError> {
        let http = crate::http::client_builder()
            .timeout(Duration::from_secs(300))
            .build()
            .map_err(|error| OnlineError::Other(format!("HTTP client: {}", error)))?;

        Ok(Self {
            bin_dir,
            http,
            ready: Mutex::new(None),
            auto_update: std::sync::atomic::AtomicBool::new(true),
            external: None,
        })
    }

    /// Tools the app installs and keeps updated itself: every command is
    /// built from `paths`, and nothing is downloaded or updated here.
    pub fn external(paths: ToolPaths) -> Result<Self, OnlineError> {
        let mut tools = Self::new(PathBuf::new())?;
        tools.external = Some(paths);
        Ok(tools)
    }

    pub fn set_auto_update(&self, enabled: bool) {
        self.auto_update.store(enabled, std::sync::atomic::Ordering::Relaxed);
    }

    /// Installs yt-dlp, or updates it now whatever the schedule.
    pub async fn update_now(&self) -> Result<ToolsStatus, OnlineError> {
        if self.external.is_some() {
            return Ok(self.status().await);
        }

        {
            let _ready = self.ready.lock().await;
            let ytdlp = self.ytdlp_path();

            if ytdlp.is_file() {
                self.update(&ytdlp)
                    .await
                    .map_err(|error| OnlineError::Tools(format!("Couldn't update yt-dlp: {}", error)))?;
                self.mark_updated();
            }
        }

        self.ensure().await?;
        Ok(self.status().await)
    }

    fn ytdlp_path(&self) -> PathBuf {
        self.bin_dir.join(format!("yt-dlp{}", EXE_SUFFIX))
    }

    /// Reports what's installed without installing anything.
    pub async fn status(&self) -> ToolsStatus {
        if let Some(paths) = &self.external {
            let mut command = paths.ytdlp_command();
            command.arg("--version");
            let version = command
                .output()
                .await
                .ok()
                .filter(|output| output.status.success())
                .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string());

            return ToolsStatus {
                ytdlp_installed: version.is_some(),
                ytdlp_version: version,
                js_runtime: js_runtime_name(&paths.js_runtime_args),
                ffmpeg: paths.prefix_args.iter().any(|arg| arg == "--ffmpeg-location"),
            };
        }

        let ytdlp = self.ytdlp_path();
        let installed = ytdlp.is_file();

        ToolsStatus {
            ytdlp_installed: installed,
            ytdlp_version: if installed { version(&ytdlp).await } else { None },
            js_runtime: detect_js_runtime().map(|(name, _)| name.to_string()),
            ffmpeg: find_on_path("ffmpeg").is_some(),
        }
    }

    /// Installs yt-dlp if needed, updates it if the last check is stale, and
    /// returns the paths. Concurrent callers wait for one install.
    pub async fn ensure(&self) -> Result<ToolPaths, OnlineError> {
        if let Some(paths) = &self.external {
            return Ok(paths.clone());
        }

        let mut ready = self.ready.lock().await;

        if let Some(paths) = ready.as_ref() {
            return Ok(paths.clone());
        }

        let ytdlp = self.ytdlp_path();

        if !ytdlp.is_file() {
            self.install(&ytdlp).await?;
            self.mark_updated();
        } else if self.auto_update.load(std::sync::atomic::Ordering::Relaxed) && self.update_due() {
            // A failed update leaves the working binary in place.
            if let Err(error) = self.update(&ytdlp).await {
                eprintln!("yt-dlp update failed: {}", error);
            }
            self.mark_updated();
        }

        let js_runtime_args = match detect_js_runtime() {
            Some((_, args)) => args,
            None => {
                eprintln!("No JavaScript runtime (deno, node, bun) found; some YouTube videos may fail.");
                Vec::new()
            }
        };

        let paths = ToolPaths { ytdlp, js_runtime_args, ..ToolPaths::default() };
        *ready = Some(paths.clone());

        Ok(paths)
    }

    async fn install(&self, destination: &Path) -> Result<(), OnlineError> {
        let tools_error = |message: String| OnlineError::Tools(message);

        let sums = self
            .http
            .get(format!("{}/SHA2-256SUMS", RELEASE_BASE))
            .send()
            .await
            .and_then(|response| response.error_for_status())
            .map_err(|error| tools_error(format!("Couldn't fetch yt-dlp checksums: {}", error)))?
            .text()
            .await
            .map_err(|error| tools_error(format!("Couldn't read yt-dlp checksums: {}", error)))?;

        let expected = expected_sha256(&sums, RELEASE_ASSET)
            .ok_or_else(|| tools_error(format!("No checksum published for {}", RELEASE_ASSET)))?;

        let binary = self
            .http
            .get(format!("{}/{}", RELEASE_BASE, RELEASE_ASSET))
            .send()
            .await
            .and_then(|response| response.error_for_status())
            .map_err(|error| tools_error(format!("Couldn't download yt-dlp: {}", error)))?
            .bytes()
            .await
            .map_err(|error| tools_error(format!("Couldn't download yt-dlp: {}", error)))?;

        let actual = hex(&Sha256::digest(&binary));

        if actual != expected {
            return Err(tools_error(format!(
                "yt-dlp checksum mismatch (expected {}, got {})",
                expected, actual
            )));
        }

        let destination = destination.to_path_buf();

        tokio::task::spawn_blocking(move || -> Result<(), String> {
            atomic_write(&destination, &binary)?;
            make_executable(&destination)
        })
        .await
        .map_err(|error| tools_error(error.to_string()))?
        .map_err(|error| tools_error(format!("Couldn't save yt-dlp: {}", error)))
    }

    async fn update(&self, ytdlp: &Path) -> Result<(), String> {
        let mut command = Command::new(ytdlp);
        command.arg("-U").stdin(Stdio::null()).kill_on_drop(true);
        hide_console(&mut command);

        let output = tokio::time::timeout(Duration::from_secs(120), command.output())
            .await
            .map_err(|_| "timed out".to_string())?
            .map_err(|error| error.to_string())?;

        if output.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    }

    fn update_due(&self) -> bool {
        std::fs::metadata(self.bin_dir.join(UPDATE_MARKER))
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_none_or(|age| age >= UPDATE_INTERVAL)
    }

    fn mark_updated(&self) {
        let _ = atomic_write(&self.bin_dir.join(UPDATE_MARKER), b"");
    }
}

async fn version(ytdlp: &Path) -> Option<String> {
    let mut command = Command::new(ytdlp);
    command.arg("--version").stdin(Stdio::null()).kill_on_drop(true);
    hide_console(&mut command);

    let output = command.output().await.ok()?;

    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Deno needs no flag (yt-dlp's default); others must be enabled explicitly.
fn detect_js_runtime() -> Option<(&'static str, Vec<String>)> {
    if find_on_path("deno").is_some() {
        return Some(("deno", Vec::new()));
    }

    ["node", "bun"].into_iter().find_map(|name| {
        find_on_path(name).map(|_| (name, vec!["--js-runtimes".to_string(), name.to_string()]))
    })
}

/// "quickjs" for `--js-runtimes quickjs:/path/libqjs.so`, and so on.
fn js_runtime_name(args: &[String]) -> Option<String> {
    let position = args.iter().position(|arg| arg == "--js-runtimes")?;
    let value = args.get(position + 1)?;
    Some(value.split(':').next().unwrap_or(value).to_string())
}

/// Note: apps launched from a desktop shortcut get a minimal PATH, so a Node
/// installed through nvm is only found when the app is started from a shell.
pub fn find_on_path(name: &str) -> Option<PathBuf> {
    let file_name = format!("{}{}", name, EXE_SUFFIX);

    env::split_paths(&env::var_os("PATH")?)
        .map(|dir| dir.join(&file_name))
        .find(|candidate| candidate.is_file())
}

/// Finds `asset` in a `sha256sum`-style listing ("<hex>  <name>").
fn expected_sha256(sums: &str, asset: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?.trim_start_matches('*');

        (name == asset).then(|| hash.to_ascii_lowercase())
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{:02x}", byte)).collect()
}

#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).map_err(|error| error.to_string())
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn hide_console(command: &mut Command) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_console(_command: &mut Command) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_asset_checksum() {
        let sums = "aaa111  yt-dlp\nBBB222  yt-dlp_linux\nccc333  yt-dlp_linux.zip\n";

        assert_eq!(expected_sha256(sums, "yt-dlp_linux").as_deref(), Some("bbb222"));
        assert_eq!(expected_sha256(sums, "yt-dlp_macos"), None);
    }
}
