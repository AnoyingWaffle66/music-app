//! Boot configuration: what the server needs before it can start, read from
//! a TOML file and environment variables. Settings that can change while it
//! runs live in the database instead (see `settings.rs`).

use std::{
    env,
    net::SocketAddr,
    path::{Path, PathBuf},
};

use serde::Deserialize;

/// Loopback only: the apps reach the server through SSH. Listening on the
/// network means plain HTTP there (see [`Config::exposure_warning`]).
pub const DEFAULT_LISTEN: &str = "127.0.0.1:4600";
const DEFAULT_CONFIG_FILE: &str = "server.toml";
const DATABASE_FILE: &str = "music-server.db";

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct FileConfig {
    listen: Option<String>,
    data_dir: Option<PathBuf>,
    library_dir: Option<PathBuf>,
    name: Option<String>,
    behind_proxy: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub listen: SocketAddr,
    /// Holds the database, yt-dlp, the artwork cache and the trash.
    pub data_dir: PathBuf,
    /// The music. Separate from `data_dir`, which a scan must not see.
    pub library_dir: PathBuf,
    /// What devices show for this server.
    pub name: String,
    /// Reached through a reverse proxy that adds HTTPS.
    pub behind_proxy: bool,
    /// The file the settings came from, if any.
    pub config_path: Option<PathBuf>,
}

impl Config {
    /// Reads `explicit`, else `$MUSIC_SERVER_CONFIG`, else `./server.toml` if
    /// it exists, then applies `MUSIC_SERVER_*` environment variables.
    pub fn load(explicit: Option<PathBuf>) -> Result<Self, String> {
        let path = explicit
            .or_else(|| env::var_os("MUSIC_SERVER_CONFIG").map(PathBuf::from))
            .or_else(|| {
                let default = PathBuf::from(DEFAULT_CONFIG_FILE);
                default.is_file().then_some(default)
            });

        let file = match &path {
            Some(path) => {
                let text = std::fs::read_to_string(path)
                    .map_err(|error| format!("Couldn't read {}: {}", path.display(), error))?;
                toml::from_str::<FileConfig>(&text)
                    .map_err(|error| format!("Invalid {}: {}", path.display(), error))?
            }
            None => FileConfig::default(),
        };

        // Relative data dirs are relative to the config file, so the server
        // finds its data whatever directory it's started from.
        let base = path
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .unwrap_or_default();

        let listen = env_string("MUSIC_SERVER_LISTEN")
            .or(file.listen)
            .unwrap_or_else(|| DEFAULT_LISTEN.to_string());
        let listen = listen
            .parse::<SocketAddr>()
            .map_err(|_| format!("Invalid listen address {:?} (expected e.g. {})", listen, DEFAULT_LISTEN))?;

        let data_dir = match env_string("MUSIC_SERVER_DATA_DIR") {
            Some(dir) => PathBuf::from(dir),
            None => base.join(file.data_dir.unwrap_or_else(|| PathBuf::from("data"))),
        };

        let library_dir = match env_string("MUSIC_SERVER_LIBRARY_DIR") {
            Some(dir) => PathBuf::from(dir),
            None => base.join(file.library_dir.unwrap_or_else(|| PathBuf::from("library"))),
        };

        let name = env_string("MUSIC_SERVER_NAME")
            .or(file.name)
            .or_else(|| env_string("COMPUTERNAME"))
            .or_else(|| env_string("HOSTNAME"))
            .unwrap_or_else(|| "Music server".to_string());

        let behind_proxy = match env_string("MUSIC_SERVER_BEHIND_PROXY") {
            Some(value) => matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes"),
            None => file.behind_proxy.unwrap_or(false),
        };

        // Absolute, so the paths devices are shown mean something.
        let absolute = |path: PathBuf| std::path::absolute(&path).unwrap_or(path);

        Ok(Self {
            listen,
            data_dir: absolute(data_dir),
            library_dir: absolute(library_dir),
            name,
            behind_proxy,
            config_path: path.map(absolute),
        })
    }

    /// A warning when the server takes connections from other machines over
    /// plain HTTP, where device tokens and pairing codes can be read off the
    /// network. None for loopback, or behind an HTTPS reverse proxy.
    pub fn exposure_warning(&self) -> Option<String> {
        if self.listen.ip().is_loopback() || self.behind_proxy {
            return None;
        }

        Some(format!(
            "WARNING: listening on {} over plain HTTP. Anyone on that network can read device tokens \
             and pairing codes as they pass. Listen on 127.0.0.1 and connect through SSH (as the app does), \
             or put the server behind a reverse proxy with HTTPS and set behind_proxy = true.",
            self.listen
        ))
    }

    /// Creates the data folder, readable by this account only: it holds the
    /// database, the Spotify login and the trash. Also tightens an existing
    /// folder made before this was done.
    pub fn prepare_data_dir(&self) -> Result<(), String> {
        let dir = &self.data_dir;
        std::fs::create_dir_all(dir).map_err(|error| format!("Couldn't create {}: {}", dir.display(), error))?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|error| format!("Couldn't make {} private: {}", dir.display(), error))?;
        }

        Ok(())
    }

    pub fn database_path(&self) -> PathBuf {
        self.data_dir.join(DATABASE_FILE)
    }

    /// Where deleted songs go.
    pub fn trash_dir(&self) -> PathBuf {
        self.data_dir.join("trash")
    }
}

fn env_string(name: &str) -> Option<String> {
    env::var(name).ok().map(|value| value.trim().to_string()).filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(listen: &str, behind_proxy: bool) -> Config {
        Config {
            listen: listen.parse().unwrap(),
            data_dir: PathBuf::from("data"),
            library_dir: PathBuf::from("library"),
            name: "Test".into(),
            behind_proxy,
            config_path: None,
        }
    }

    #[test]
    fn plain_http_on_the_network_is_warned_about() {
        assert!(DEFAULT_LISTEN.parse::<SocketAddr>().unwrap().ip().is_loopback());
        assert!(config("127.0.0.1:4600", false).exposure_warning().is_none());
        assert!(config("[::1]:4600", false).exposure_warning().is_none());
        assert!(config("0.0.0.0:4600", false).exposure_warning().is_some());
        assert!(config("192.168.1.10:4600", false).exposure_warning().is_some());
        assert!(config("0.0.0.0:4600", true).exposure_warning().is_none(), "HTTPS proxy in front");
    }
}
