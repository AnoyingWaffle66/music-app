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
mod media;
mod online;
mod playback;
mod routes;
mod service;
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
    /// Recent wrong pairing codes, to slow down guessing.
    pub pairing_failures: Mutex<routes::pairing::PairingFailures>,
    /// Live-update connections that haven't signed in yet.
    pub pending_sockets: std::sync::atomic::AtomicUsize,
    /// Smaller copies of songs, for devices that ask for them.
    pub transcoder: media::Transcoder,
}

impl AppState {
    /// Starts the library (folder from the boot config) and downloads with
    /// the app's fixed behaviour. Call once, within a Tokio runtime.
    pub fn start_library(&self) {
        let library = &self.config.library_dir;

        if let Some(conflict) = settings::folder_conflict(library, &self.config.data_dir) {
            eprintln!("Not using the library folder: {}", conflict);
            self.library.set_problem(Some(conflict));
            self.library.configure(None, false);
        } else if let Err(error) = std::fs::create_dir_all(library) {
            // E.g. a network drive that's down: use the folder anyway, so the
            // folder checks report it and pick it up once it's back.
            eprintln!("Couldn't create the library folder {}: {}", library.display(), error);
            self.library.configure(Some(library.clone()), true);
        } else {
            self.library.set_problem(None);
            self.library.configure(Some(library.clone()), true);
        }

        self.library.start_folder_checks();

        self.online.configure(
            Some(settings::NAMING_TEMPLATE.to_string()),
            settings::MAX_CONCURRENT_DOWNLOADS,
            true,
        );
        online::load_paused(self);
    }
}

impl AppState {
    pub fn new(config: Config, db: Db) -> Result<Self, String> {
        let server_id = db.server_id().map_err(|error| format!("{:?}", error))?;

        let library = Library::new(config.data_dir.join("library-index.json"));
        let lyrics = std::sync::Arc::new(music_core::lyrics::Lyrics::new(&config.data_dir)?);
        let online = OnlineService::new(config.data_dir.join("bin"), config.data_dir.join("downloads"))?
            .with_lyrics(lyrics);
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
        let transcoder = media::Transcoder::new(config.data_dir.join("converted"));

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
            pairing_failures: Mutex::default(),
            pending_sockets: Default::default(),
            transcoder,
        })
    }
}

/// "music-server 0.11.0": what `--version` prints, and one piece of text in
/// the program file, where the desktop app reads which version it carries
/// (so it never replaces a newer server with an older one).
pub const PROGRAM_VERSION: &str = concat!("music-server ", env!("CARGO_PKG_VERSION"));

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

/// The other way: `2026-12-01T09:30:00.000Z` (as `iso_time` writes it, the
/// fraction optional) to Unix ms. `None` for anything else.
pub fn parse_iso_time(text: &str) -> Option<i64> {
    let text = text.strip_suffix('Z')?;
    let (date, time) = text.split_once('T')?;
    let mut date_parts = date.splitn(3, '-').map(|part| part.parse::<i64>().ok());
    let (year, month, day) = (date_parts.next()??, date_parts.next()??, date_parts.next()??);
    let (clock, fraction) = time.split_once('.').unwrap_or((time, "0"));
    let mut clock_parts = clock.splitn(3, ':').map(|part| part.parse::<i64>().ok());
    let (hour, minute, second) = (clock_parts.next()??, clock_parts.next()??, clock_parts.next()??);
    let millis: i64 = format!("{:0<3}", fraction).get(..3)?.parse().ok()?;

    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    // Days since 1970-01-01 from the civil date (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    Some(days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1000 + millis)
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

    #[test]
    fn iso_times_parse_back() {
        for ms in [0, 1_796_174_817_281, 951_782_400_000, -1] {
            assert_eq!(super::parse_iso_time(&super::iso_time(ms)), Some(ms));
        }
        assert_eq!(super::parse_iso_time("2026-12-02T01:26:57Z"), Some(1_796_174_817_000));
        assert_eq!(super::parse_iso_time("yesterday"), None);
        assert_eq!(super::parse_iso_time("2026-13-02T01:26:57Z"), None);
    }
}

enum Command {
    Serve,
    PairingCode { json: bool },
    Service(String),
    Help,
    Version,
}

const SERVICE_ACTIONS: &[&str] = &["install", "start", "stop", "status", "uninstall"];

fn parse_args() -> Result<(Command, Option<PathBuf>), String> {
    let mut command = None;
    let mut config = None;
    let mut json = false;
    let mut args = std::env::args().skip(1);

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--config" | "-c" => {
                config = Some(PathBuf::from(args.next().ok_or("--config needs a path")?));
            }
            "--json" => json = true,
            "--help" | "-h" | "help" => command = Some(Command::Help),
            "--version" | "-V" => command = Some(Command::Version),
            "serve" if command.is_none() => command = Some(Command::Serve),
            "pairing-code" if command.is_none() => command = Some(Command::PairingCode { json: false }),
            "service" if command.is_none() => {
                let action = args.next().ok_or("service needs an action: install, start, stop, status or uninstall")?;
                if !SERVICE_ACTIONS.contains(&action.as_str()) {
                    return Err(format!("Unknown service action: {}", action));
                }
                command = Some(Command::Service(action));
            }
            other => return Err(format!("Unknown argument: {}", other)),
        }
    }

    let command = match command.unwrap_or(Command::Serve) {
        Command::PairingCode { .. } => Command::PairingCode { json },
        other => other,
    };

    Ok((command, config))
}

/// Runs a `service` action and prints its outcome as JSON, for the app.
fn run_service(action: &str, config: Option<PathBuf>) -> Result<(), String> {
    let config = config.unwrap_or_else(|| PathBuf::from("server.toml"));
    let paths = service::Paths::new(&config)?;

    let status = match action {
        "install" => service::install(&paths)?,
        "start" => service::start(&paths)?,
        "stop" => service::stop(&paths)?,
        "uninstall" => service::uninstall(&paths)?,
        _ => service::status(&paths),
    };

    println!("{}", serde_json::to_string(&status).map_err(|error| error.to_string())?);
    Ok(())
}

const HELP: &str = "\
music-server: the self-hosted server for the music app

Usage:
  music-server [serve] [--config PATH]          Run the server
  music-server pairing-code [--json] [--config PATH]
                                                Print a code to pair a device
  music-server service install|start|stop|status|uninstall [--config PATH]
                                                Run in the background (Linux)

The config file defaults to ./server.toml (see server.example.toml).
";

fn print_pairing_code(state: &AppState, json: bool) -> Result<(), String> {
    let (code, expires_at) = auth::create_pairing_code(state).map_err(|error| format!("{:?}", error))?;
    let minutes = auth::PAIRING_CODE_TTL_MS / 60_000;

    if json {
        println!("{}", serde_json::json!({ "code": code, "expiresAt": expires_at }));
        return Ok(());
    }

    println!();
    println!("  Pairing code: {}   (valid for {} minutes, single use)", code, minutes);
    println!("  In the app: Settings > Server > Pair this device.");
    println!();

    Ok(())
}

fn open_state(config_path: Option<PathBuf>) -> Result<AppState, String> {
    let config = Config::load(config_path)?;
    config.prepare_data_dir()?;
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
    if let Some(warning) = config.exposure_warning() {
        eprintln!("  {}", warning);
    }
    println!("  Data: {}", config.data_dir.display());

    println!("  Library: {}", config.library_dir.display());
    state.start_library();
    trash::spawn_purger(state.clone());
    // Imports interrupted by a restart carry on.
    spotify_import::resume(&state);

    let paired = state.db.device_count().map_err(|error| format!("{:?}", error))?;

    if paired == 0 {
        println!("  No devices are paired yet.");
        print_pairing_code(&state, false)?;
    } else {
        println!("  {} paired device(s). For a pairing code, run: music-server pairing-code", paired);
    }

    // With the peer's address, which pairing counts wrong codes by.
    let app = routes::router(state.clone()).into_make_service_with_connect_info::<std::net::SocketAddr>();

    axum::serve(listener, app)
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
            println!("{}", PROGRAM_VERSION);
            Ok(())
        }
        Command::PairingCode { json } => open_state(config).and_then(|state| print_pairing_code(&state, json)),
        Command::Service(action) => run_service(&action, config),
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
