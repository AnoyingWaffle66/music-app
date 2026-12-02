//! music-server: the self-hosted server for the music app.
//!
//! Usage:
//!   music-server [serve] [--config PATH]   Run the server.
//!   music-server pairing-code [--config PATH]
//!                                          Print a code to pair a device.

mod auth;
mod config;
mod db;
mod error;
mod library;
mod routes;
mod settings;

use std::{
    path::PathBuf,
    process::ExitCode,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use config::Config;
use db::Db;
use library::Library;

pub struct AppState {
    pub config: Config,
    pub db: Db,
    pub library: Arc<Library>,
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
        self.library
            .configure(settings.library_path.as_ref().map(PathBuf::from), settings.watch_library);
    }
}

impl AppState {
    pub fn new(config: Config, db: Db) -> Result<Self, String> {
        let server_id = db.server_id().map_err(|error| format!("{:?}", error))?;

        let library = Library::new(config.data_dir.join("library-index.json"));

        Ok(Self {
            config,
            db,
            library,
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
