//! music-server: the self-hosted server for the music app.
//!
//! Usage:
//!   music-server [serve] [--config PATH]   Run the server.
//!   music-server pairing-code [--config PATH]
//!                                          Print a code to pair a device.

mod auth;
mod collections;
mod config;
mod db;
mod error;
mod events;
mod library;
mod online;
mod playback;
mod routes;
mod settings;
mod spotify_import;
mod trash;

use std::{
    path::PathBuf,
    process::ExitCode,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use config::Config;
use db::Db;
use events::Events;
use library::Library;
use music_core::online::OnlineService;

pub struct AppState {
    pub config: Config,
    pub db: Db,
    pub library: Arc<Library>,
    pub online: Arc<OnlineService>,
    pub spotify: music_core::spotify::SpotifyClient,
    pub importer: spotify_import::Importer,
    pub events: Events,
    /// Devices connected for live updates.
    pub presence: playback::Presence,
    /// The latest progress of recent download jobs, for devices that
    /// connect midway: job id → (update, when).
    pub downloads: Mutex<std::collections::HashMap<String, (serde_json::Value, i64)>>,
    pub server_id: String,
    /// Unix ms.
    pub started_at: i64,
    /// When recent wrong pairing codes were sent (Unix ms).
    pub pairing_failures: Mutex<Vec<i64>>,
}

impl AppState {
    /// Points the library at the library folder setting. Call within a
    /// Tokio runtime, at startup and whenever the settings change.
    pub fn apply_library_settings(&self, settings: &settings::ServerSettings) {
        let library = settings.library_path.as_ref().map(PathBuf::from);
        // Saved before the check existed: refuse it rather than scan the
        // server's own files.
        let conflict = library.as_deref().and_then(|library| {
            settings::folder_conflict(
                library,
                &self.config.data_dir,
                &settings::trash_dir(settings, &self.config.data_dir),
            )
        });

        match conflict {
            Some(conflict) => {
                eprintln!("Not using the library folder: {}", conflict);
                self.library.configure(None, false);
                self.library.set_problem(Some(conflict));
            }
            None => {
                self.library.set_problem(None);
                self.library.configure(library, settings.watch_library);
            }
        }
        self.online.configure(
            Some(settings.naming_template.clone()),
            settings.max_concurrent_downloads as usize,
            settings.yt_dlp_auto_update,
        );
    }
}

impl AppState {
    pub fn new(config: Config, db: Db) -> Result<Self, String> {
        let server_id = db.server_id().map_err(|error| format!("{:?}", error))?;

        let library = Library::new(config.data_dir.join("library-index.json"));
        let online = OnlineService::new(config.data_dir.join("bin"), config.data_dir.join("downloads"))?;
        let events = Events::new();

        // Weak: the library owns this callback.
        let weak = Arc::downgrade(&library);
        let library_events = events.clone();
        library.set_on_change(move || {
            if let Some(library) = weak.upgrade() {
                library_events.publish("library", serde_json::to_value(library.status()).unwrap_or_default());
            }
        });

        let spotify = music_core::spotify::SpotifyClient::new(config.data_dir.join("spotify.json"))?;

        Ok(Self {
            config,
            db,
            library,
            online: Arc::new(online),
            spotify,
            importer: spotify_import::Importer::default(),
            events,
            presence: playback::Presence::default(),
            downloads: Mutex::new(std::collections::HashMap::new()),
            server_id,
            started_at: now_ms(),
            pairing_failures: Mutex::new(Vec::new()),
        })
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// `ms` (Unix) as ISO 8601 in UTC, exactly like JavaScript's
/// `toISOString()` (e.g. 2026-12-01T09:30:00.000Z), which the apps compare
/// as text.
pub fn iso_time(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let in_day = ms.rem_euclid(86_400_000);

    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year,
        month,
        day,
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000
    )
}

pub fn iso_now() -> String {
    iso_time(now_ms())
}

#[cfg(test)]
mod tests {
    #[test]
    fn iso_times_match_javascript() {
        assert_eq!(super::iso_time(0), "1970-01-01T00:00:00.000Z");
        // new Date(1796174817281).toISOString()
        assert_eq!(super::iso_time(1_796_174_817_281), "2026-12-02T01:26:57.281Z");
        assert_eq!(super::iso_time(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(super::iso_time(-1), "1969-12-31T23:59:59.999Z");
    }
}

enum Command {
    Serve,
    PairingCode,
    Help,
    Version,
}

fn parse_args() -> Result<(Command, Option<PathBuf>), String> {
    let mut command = None;
    let mut config = None;
    let mut args = std::env::args().skip(1);

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--config" | "-c" => {
                config = Some(PathBuf::from(args.next().ok_or("--config needs a path")?));
            }
            "--help" | "-h" | "help" => command = Some(Command::Help),
            "--version" | "-V" => command = Some(Command::Version),
            "serve" if command.is_none() => command = Some(Command::Serve),
            "pairing-code" if command.is_none() => command = Some(Command::PairingCode),
            other => return Err(format!("Unknown argument: {}", other)),
        }
    }

    Ok((command.unwrap_or(Command::Serve), config))
}

const HELP: &str = "\
music-server: the self-hosted server for the music app

Usage:
  music-server [serve] [--config PATH]          Run the server
  music-server pairing-code [--config PATH]     Print a code to pair a device

The config file defaults to ./server.toml (see server.example.toml).
";

fn print_pairing_code(state: &AppState) -> Result<(), String> {
    let (code, _) = auth::create_pairing_code(state).map_err(|error| format!("{:?}", error))?;
    let minutes = auth::PAIRING_CODE_TTL_MS / 60_000;

    println!();
    println!("  Pairing code: {}   (valid for {} minutes, single use)", code, minutes);
    println!("  In the app: Settings > Server > Pair this device.");
    println!();

    Ok(())
}

fn open_state(config_path: Option<PathBuf>) -> Result<AppState, String> {
    let config = Config::load(config_path)?;
    let db = Db::open(&config.database_path())?;
    AppState::new(config, db)
}

async fn serve(state: AppState) -> Result<(), String> {
    let state = Arc::new(state);
    let config = &state.config;

    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|error| format!("Couldn't listen on {}: {}", config.listen, error))?;

    println!("music-server {} \"{}\"", env!("CARGO_PKG_VERSION"), config.name);
    println!("  Listening on http://{}", config.listen);
    println!("  Data: {}", config.data_dir.display());

    let settings = settings::load(&state.db).map_err(|error| format!("{:?}", error))?;
    match &settings.library_path {
        Some(path) => println!("  Library: {}", path),
        None => println!("  Library: not set yet (choose it in the app: Settings > Server)"),
    }
    state.apply_library_settings(&settings);
    trash::spawn_purger(state.clone());
    // Imports interrupted by a restart carry on.
    spotify_import::resume(&state);

    let paired = state.db.device_count().map_err(|error| format!("{:?}", error))?;

    if paired == 0 {
        println!("  No devices are paired yet.");
        print_pairing_code(&state)?;
    } else {
        println!("  {} paired device(s). For a pairing code, run: music-server pairing-code", paired);
    }

    axum::serve(listener, routes::router(state.clone()))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
            println!("Shutting down.");
        })
        .await
        .map_err(|error| error.to_string())
}

fn main() -> ExitCode {
    let result = parse_args().and_then(|(command, config)| match command {
        Command::Help => {
            print!("{}", HELP);
            Ok(())
        }
        Command::Version => {
            println!("music-server {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Command::PairingCode => open_state(config).and_then(|state| print_pairing_code(&state)),
        Command::Serve => {
            let state = open_state(config)?;
            tokio::runtime::Runtime::new()
                .map_err(|error| error.to_string())?
                .block_on(serve(state))
        }
    });

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Error: {}", error);
            ExitCode::FAILURE
        }
    }
}
