//! Boot configuration: what the server needs before it can start, read from
//! a TOML file and environment variables. Settings that can change while it
//! runs live in the database instead (see `settings.rs`).

use std::{
    env,
    net::SocketAddr,
    path::{Path, PathBuf},
};

use serde::Deserialize;

pub const DEFAULT_LISTEN: &str = "0.0.0.0:4600";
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
