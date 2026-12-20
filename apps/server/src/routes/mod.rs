//! The HTTP API, under `/api`. Everything except `health` and `pair` needs a
//! paired device's token (see `auth.rs`).

mod collections;
mod devices;
mod info;
mod library;
mod online;
pub mod pairing;
mod playback;
mod settings;
mod spotify;

use std::sync::Arc;

use axum::{
    extract::DefaultBodyLimit,
    http::header,
    routing::{delete, get, patch, post, put},
    Router,
};
use tower_http::cors::{Any, CorsLayer};

use crate::AppState;

pub fn router(state: Arc<AppState>) -> Router {
    // Apps call the API from their own origins (the desktop's webview, later
    // the mobile app). Any origin is fine: auth is a bearer token, never a
    // cookie, so another site can't borrow a device's access. Headers are
    // listed by name because browsers never let `*` cover Authorization.
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);

    Router::new()
        .route("/api/health", get(info::health))
        .route("/api/pair", post(pairing::pair))
        .route("/api/pairing-codes", post(pairing::create_code))
        .route("/api/info", get(info::info))
        .route("/api/server/retire", post(info::retire))
        .route("/api/devices", get(devices::list))
        .route("/api/devices/current", patch(devices::rename_current))
        .route("/api/devices/{id}", delete(devices::remove))
        .route("/api/settings", get(settings::get).patch(settings::update))
        .route("/api/library", get(library::list))
        .route("/api/library/status", get(library::status))
        .route("/api/library/scan", post(library::scan))
        .route(
            "/api/library/files",
            put(library::upload).layer(DefaultBodyLimit::max(library::MAX_UPLOAD_BYTES)),
        )
        .route("/api/tracks/{id}/file", get(library::file))
        .route("/api/tracks/{id}/lyrics", get(library::lyrics))
        .route("/api/tracks/{id}/lyrics/refresh", post(library::refresh_lyrics))
        .route("/api/tracks/{id}/artwork", get(library::artwork))
        .route("/api/tracks/{id}", delete(collections::delete_track))
        .route("/api/collections", get(collections::all))
        .route("/api/playlists", get(collections::playlists).post(collections::create))
        .route("/api/playlists/import", post(collections::import))
        .route("/api/playlists/{id}", patch(collections::rename).delete(collections::delete))
        .route("/api/playlists/{id}/entries", post(collections::add_tracks))
        .route("/api/playlists/{id}/entries/{entry_id}", delete(collections::remove_entry))
        .route("/api/playlists/{id}/entries/{entry_id}/position", put(collections::move_entry))
        .route("/api/likes", get(collections::likes))
        .route("/api/likes/import", post(collections::import_likes))
        .route("/api/likes/{track_id}", put(collections::like).delete(collections::unlike))
        .route("/api/likes/{track_id}/liked-at", put(collections::set_liked_at))
        .route("/api/track-ids/replace", post(collections::replace_track_ids))
        .route("/api/deleted-songs", get(collections::deleted))
        .route("/api/deleted-songs/import", post(collections::import_deleted))
        .route("/api/deleted-songs/{id}", delete(collections::forget))
        .route("/api/deleted-songs/{id}/restore", post(collections::restore))
        .route("/api/events", get(crate::events::connect))
        .route(
            "/api/playback",
            get(playback::devices).put(playback::report).layer(DefaultBodyLimit::max(crate::playback::MAX_STATE_BYTES + 1024)),
        )
        .route("/api/devices/{id}/commands", post(playback::command))
        .route("/api/history", get(playback::history).post(playback::record))
        .route("/api/spotify", get(spotify::status))
        .route("/api/spotify/session", post(spotify::connect).delete(spotify::disconnect))
        .route("/api/spotify/library", get(spotify::library))
        .route("/api/spotify/import", get(spotify::import_state).post(spotify::start))
        .route("/api/spotify/import/items/{id}", delete(spotify::skip))
        .route("/api/spotify/import/items/{id}/retry", post(spotify::retry))
        .route("/api/spotify/import/items/{id}/choice", post(spotify::choose))
        .route("/api/spotify/import/clear-finished", post(spotify::clear_finished))
        .route("/api/spotify/import/cancel-all", post(spotify::cancel_all))
        .route("/api/online/search", get(online::search))
        .route("/api/online/match", post(online::find_match))
        .route("/api/online/preview", get(online::preview))
        .route("/api/online/tools", get(online::tools))
        .route("/api/online/tools/update", post(online::update_tools))
        .route("/api/downloads", get(online::downloads).post(online::start_download))
        .route("/api/downloads/paused", get(online::downloads_paused).put(online::set_downloads_paused))
        .route("/api/downloads/{job_id}", delete(online::cancel_download))
        .route("/api/tracks/{id}/redownload", post(online::redownload).delete(online::cancel_redownload))
        .route(
            "/api/tracks/{id}/cover",
            put(online::set_cover).layer(DefaultBodyLimit::max(online::MAX_COVER_BYTES + 1024)),
        )
        .layer(cors)
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use axum::{
        body::Body,
        http::{header, Method, Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use super::*;
    use crate::{auth, config::Config, db::Db};

    fn app() -> (Router, Arc<AppState>) {
        let config = Config {
            listen: crate::config::DEFAULT_LISTEN.parse().unwrap(),
            // Its own folder: libraries elsewhere in the temp dir mustn't be inside it.
            data_dir: std::env::temp_dir().join(format!("server-data-{}", uuid::Uuid::new_v4())),
            library_dir: std::env::temp_dir().join(format!("server-library-{}", uuid::Uuid::new_v4())),
            name: "Test server".into(),
            behind_proxy: false,
            config_path: None,
        };
        let state = Arc::new(AppState::new(config, Db::open_in_memory()).unwrap());
        (router(state.clone()), state)
    }

    async fn call(app: &Router, method: Method, uri: &str, token: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(uri);

        if let Some(token) = token {
            request = request.header(header::AUTHORIZATION, format!("Bearer {}", token));
        }

        let request = match body {
            Some(body) => request
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string())),
            None => request.body(Body::empty()),
        }
        .unwrap();

        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let json = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap() };

        (status, json)
    }

    async fn pair(app: &Router, state: &AppState, name: &str) -> (String, String) {
        let (code, _) = auth::create_pairing_code(state).unwrap();
        let (status, body) = call(app, Method::POST, "/api/pair", None, Some(json!({ "code": code, "deviceName": name }))).await;
        assert_eq!(status, StatusCode::OK, "{}", body);
        (body["deviceId"].as_str().unwrap().into(), body["token"].as_str().unwrap().into())
    }

    #[tokio::test]
    async fn health_is_public() {
        let (app, _) = app();
        let (status, body) = call(&app, Method::GET, "/api/health", None, None).await;

        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["service"], "music-server");
        assert_eq!(body["name"], "Test server");
    }

    #[tokio::test]
    async fn cors_preflight_allows_the_authorization_header() {
        let (app, _) = app();
        let request = Request::builder()
            .method(Method::OPTIONS)
            .uri("/api/info")
            .header(header::ORIGIN, "http://tauri.localhost")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
            .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "authorization")
            .body(Body::empty())
            .unwrap();

        let response = app.oneshot(request).await.unwrap();
        let allowed = response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS].to_str().unwrap().to_lowercase();

        // Browsers don't let "*" cover Authorization; it must be named.
        assert!(allowed.split(',').any(|h| h.trim() == "authorization"), "{}", allowed);
    }

    #[tokio::test]
    async fn a_library_inside_the_data_folder_is_refused_at_start() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;

        let mut config = state.config.clone();
        config.library_dir = config.data_dir.join("library");
        let bad = Arc::new(AppState::new(config, crate::db::Db::open_in_memory()).unwrap());
        bad.start_library();

        assert!(bad.library.status().error.unwrap().contains("data folder"));
        assert!(bad.library.root().is_none(), "not scanned");

        // The normal layout is fine, and its folder is created.
        state.start_library();
        assert!(state.config.library_dir.is_dir());
        let (_, status) = call(&app, Method::GET, "/api/library/status", Some(&token), None).await;
        assert_eq!(status["error"], Value::Null);
    }

    #[tokio::test]
    async fn everything_else_needs_a_paired_device() {
        let (app, _) = app();

        for uri in ["/api/info", "/api/devices", "/api/settings", "/api/library"] {
            let (status, body) = call(&app, Method::GET, uri, None, None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{}", uri);
            assert_eq!(body["error"]["kind"], "unauthorized");

            let (status, _) = call(&app, Method::GET, uri, Some("made-up"), None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{}", uri);
        }
    }

    #[tokio::test]
    async fn pairing_renaming_and_revoking() {
        let (app, state) = app();

        // A wrong code is refused.
        let (status, body) =
            call(&app, Method::POST, "/api/pair", None, Some(json!({ "code": "AAAA-AAAA", "deviceName": "PC" }))).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"]["kind"], "invalidPairingCode");

        let (desktop_id, desktop) = pair(&app, &state, "Desktop").await;

        // A paired device can make a code for the next one, used once.
        let (status, body) = call(&app, Method::POST, "/api/pairing-codes", Some(&desktop), None).await;
        assert_eq!(status, StatusCode::OK);
        let code = body["code"].as_str().unwrap().to_lowercase();
        let pairing = json!({ "code": code, "deviceName": "Laptop" });
        let (status, body) = call(&app, Method::POST, "/api/pair", None, Some(pairing.clone())).await;
        assert_eq!(status, StatusCode::OK);
        let laptop = body["token"].as_str().unwrap().to_string();
        let (status, _) = call(&app, Method::POST, "/api/pair", None, Some(pairing)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let (status, body) = call(&app, Method::GET, "/api/devices", Some(&laptop), None).await;
        assert_eq!(status, StatusCode::OK);
        let devices = body.as_array().unwrap();
        assert_eq!(devices.len(), 2);
        assert_eq!(devices.iter().filter(|d| d["current"] == true).count(), 1);

        let (status, body) =
            call(&app, Method::PATCH, "/api/devices/current", Some(&laptop), Some(json!({ "name": "  Work laptop " }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["name"], "Work laptop");

        // Revoking the desktop locks it out at once.
        let (status, _) = call(&app, Method::DELETE, &format!("/api/devices/{}", desktop_id), Some(&laptop), None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = call(&app, Method::GET, "/api/info", Some(&desktop), None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = call(&app, Method::GET, "/api/info", Some(&laptop), None).await;
        assert_eq!(status, StatusCode::OK);
    }

    /// A pairing request from `ip`.
    async fn pair_from(app: &Router, ip: &str, code: &str) -> StatusCode {
        let addr: std::net::SocketAddr = format!("{}:5000", ip).parse().unwrap();
        let request = Request::post("/api/pair")
            .header(header::CONTENT_TYPE, "application/json")
            .extension(axum::extract::ConnectInfo(addr))
            .body(Body::from(json!({ "code": code, "deviceName": "x" }).to_string()))
            .unwrap();
        app.clone().oneshot(request).await.unwrap().status()
    }

    #[tokio::test]
    async fn a_guesser_is_locked_out_without_stopping_others() {
        let (app, state) = app();
        let (code, _) = auth::create_pairing_code(&state).unwrap();

        let mut last = StatusCode::OK;
        for _ in 0..pairing::MAX_FAILED_PER_CLIENT {
            last = pair_from(&app, "203.0.113.7", "ZZZZ-ZZZZ").await;
        }
        assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);

        // The guesser is refused even with the right code…
        assert_eq!(pair_from(&app, "203.0.113.7", &code).await, StatusCode::TOO_MANY_REQUESTS);
        // …while the code still works for everyone else.
        assert_eq!(pair_from(&app, "203.0.113.8", &code).await, StatusCode::OK);
    }

    #[tokio::test]
    async fn ipv6_guessers_count_by_their_block() {
        let (app, _) = app();

        for n in 0..pairing::MAX_FAILED_PER_CLIENT {
            pair_from(&app, &format!("[2001:db8:1:2::{:x}]", n + 1), "ZZZZ-ZZZZ").await;
        }
        assert_eq!(pair_from(&app, "[2001:db8:1:2::ffff]", "ZZZZ-ZZZZ").await, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(pair_from(&app, "[2001:db8:1:3::1]", "ZZZZ-ZZZZ").await, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn guessing_from_many_addresses_cancels_all_codes() {
        let (app, state) = app();
        let (code, _) = auth::create_pairing_code(&state).unwrap();

        let mut last = StatusCode::OK;
        for n in 0..pairing::MAX_FAILED_TOTAL {
            last = pair_from(&app, &format!("198.51.100.{}", n % 250), "ZZZZ-ZZZZ").await;
        }
        assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);

        // The real code was cancelled too.
        assert_eq!(pair_from(&app, "192.0.2.1", &code).await, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn settings_round_trip_with_field_errors() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;

        let (status, body) = call(&app, Method::GET, "/api/settings", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["spotifyClientId"], Value::Null);

        let (status, body) =
            call(&app, Method::PATCH, "/api/settings", Some(&token), Some(json!({ "spotifyClientId": "nope" }))).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body["error"]["field"], "spotifyClientId");

        let id = "0123456789abcdef0123456789abcdef";
        let (status, body) =
            call(&app, Method::PATCH, "/api/settings", Some(&token), Some(json!({ "spotifyClientId": id }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["spotifyClientId"], id);
    }

    #[tokio::test]
    async fn downloads_pause_is_saved_and_reported() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Phone").await;

        let (status, body) = call(&app, Method::GET, "/api/downloads/paused", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["paused"], false);

        let (status, _) =
            call(&app, Method::PUT, "/api/downloads/paused", Some(&token), Some(json!({ "paused": true }))).await;
        assert_eq!(status, StatusCode::OK);
        assert!(state.online.downloads_paused());

        // Survives a restart: the saved flag is applied again.
        state.online.set_downloads_paused(false);
        crate::online::load_paused(&state);
        let (_, body) = call(&app, Method::GET, "/api/downloads/paused", Some(&token), None).await;
        assert_eq!(body["paused"], true);
    }

    /// A short mono 16-bit WAV whose samples follow `seed`.
    fn wav(seed: u16) -> Vec<u8> {
        let samples: Vec<u8> = (0..22_050u32).flat_map(|i| ((i as u16).wrapping_mul(seed)).to_le_bytes()).collect();
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + samples.len() as u32).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&22_050u32.to_le_bytes());
        bytes.extend_from_slice(&44_100u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(samples.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&samples);
        bytes
    }

    async fn raw(app: &Router, request: Request<Body>) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let response = app.clone().oneshot(request).await.unwrap();
        let (status, headers) = (response.status(), response.headers().clone());
        (status, headers, response.into_body().collect().await.unwrap().to_bytes().to_vec())
    }

    #[tokio::test]
    async fn library_scan_stream_and_upload() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;

        let root = state.config.library_dir.clone();
        std::fs::create_dir_all(root.join("Artist")).unwrap();
        std::fs::write(root.join("Artist").join("Song.wav"), wav(7)).unwrap();

        // No library yet: scanning is refused.
        let (status, _) = call(&app, Method::POST, "/api/library/scan", Some(&token), None).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

        // Starting the library scans it; wait for that.
        state.start_library();
        let mut listing = Value::Null;
        for _ in 0..100 {
            listing = call(&app, Method::GET, "/api/library", Some(&token), None).await.1;
            if listing["status"]["scanning"] == false && listing["status"]["scannedAt"].is_number() { break; }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let tracks = listing["tracks"].as_array().unwrap();
        assert_eq!(tracks.len(), 1, "{}", listing);
        assert_eq!(tracks[0]["uri"], "Artist/Song.wav");
        assert_eq!(tracks[0]["sourceId"], "server");
        let id = tracks[0]["id"].as_str().unwrap().to_string();

        // The file streams with Range support, and only for paired devices.
        let ranged = Request::get(format!("/api/tracks/{}/file", id))
            .header(header::AUTHORIZATION, format!("Bearer {}", token))
            .header(header::RANGE, "bytes=0-3")
            .body(Body::empty()).unwrap();
        let (status, _, bytes) = raw(&app, ranged).await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(bytes, b"RIFF");
        let (status, _) = call(&app, Method::GET, &format!("/api/tracks/{}/file", id), None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let (status, body) = call(&app, Method::GET, &format!("/api/tracks/{}/artwork", id), Some(&token), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{}", body);
        let (status, _) = call(&app, Method::GET, "/api/tracks/nope/file", Some(&token), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        let upload = |path: &str, bytes: Vec<u8>| Request::put(format!("/api/library/files?path={}", urlencode(path)))
            .header(header::AUTHORIZATION, format!("Bearer {}", token))
            .body(Body::from(bytes)).unwrap();

        // New audio is stored at the asked path; a name clash gets numbered.
        let (status, _, body) = raw(&app, upload("Artist/Song.wav", wav(11))).await;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["created"], true);
        assert_eq!(body["track"]["uri"], "Artist/Song (2).wav");
        assert!(root.join("Artist").join("Song (2).wav").is_file());

        // Audio the server already has isn't stored twice.
        let (status, _, body) = raw(&app, upload("Elsewhere/Copy.wav", wav(7))).await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["created"], false);
        assert_eq!(body["track"]["id"], id);
        assert!(!root.join("Elsewhere").exists());

        for bad in ["../escape.wav", "Artist/notes.txt", "/abs.wav", "Artist/.hidden.wav"] {
            let (status, _, _) = raw(&app, upload(bad, wav(3))).await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{}", bad);
        }
        let (status, _, _) = raw(&app, upload("Artist/Noise.mp3", b"not audio at all".to_vec())).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

        // No temp files are left behind.
        let leftovers: Vec<_> = std::fs::read_dir(&root).unwrap().flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(crate::library::UPLOAD_TEMP_PREFIX)).collect();
        assert!(leftovers.is_empty());

        let (_, body) = call(&app, Method::GET, "/api/info", Some(&token), None).await;
        assert_eq!(body["trackCount"], 2);

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn lyrics_come_from_the_songs_lrc_and_follow_it_to_the_trash() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;
        let t = Some(token.as_str());

        let album = state.config.library_dir.join("Artist").join("Album");
        std::fs::create_dir_all(&album).unwrap();
        std::fs::write(album.join("Song.wav"), wav(6)).unwrap();
        std::fs::write(album.join("Song.lrc"), "[00:01.00] Hello").unwrap();
        state.start_library();

        let mut id = String::new();
        for _ in 0..100 {
            let listing = call(&app, Method::GET, "/api/library", t, None).await.1;
            if let Some(found) = listing["tracks"][0]["id"].as_str() { id = found.to_string(); break; }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(!id.is_empty());
        let (_, listing) = call(&app, Method::GET, "/api/library", t, None).await;
        assert_eq!(listing["tracks"].as_array().unwrap().len(), 1, "the .lrc isn't a song");

        // The song's own file answers; LRCLIB isn't asked.
        let (status, lyrics) = call(&app, Method::GET, &format!("/api/tracks/{}/lyrics", id), t, None).await;
        assert_eq!(status, StatusCode::OK, "{}", lyrics);
        assert_eq!(lyrics, json!({ "status": "found", "lrc": "[00:01.00] Hello" }));
        let (status, _) = call(&app, Method::GET, "/api/tracks/nope/lyrics", t, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // Deleting takes the lyrics along; restoring brings them back.
        call(&app, Method::DELETE, &format!("/api/tracks/{}", id), t, None).await;
        assert!(state.config.trash_dir().join(&id).join("Song.lrc").is_file());
        assert!(!album.join("Song.lrc").exists());
        let (status, _) = call(&app, Method::POST, &format!("/api/deleted-songs/{}/restore", id), t, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(std::fs::read_to_string(album.join("Song.lrc")).unwrap(), "[00:01.00] Hello");
        assert!(!state.config.trash_dir().join(&id).exists(), "the trash folder is cleaned up");
    }

    #[tokio::test]
    async fn playlists_likes_and_deleted_songs_over_http() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;
        let t = Some(token.as_str());

        let library = state.config.library_dir.clone();
        let trash = state.config.trash_dir();
        std::fs::create_dir_all(library.join("Artist").join("Album")).unwrap();
        std::fs::write(library.join("Artist").join("Album").join("Song.wav"), wav(5)).unwrap();
        state.start_library();

        let mut id = String::new();
        for _ in 0..100 {
            let listing = call(&app, Method::GET, "/api/library", t, None).await.1;
            if let Some(found) = listing["tracks"][0]["id"].as_str() { id = found.to_string(); break; }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(!id.is_empty());

        // Playlists and likes.
        let (status, playlist) = call(&app, Method::POST, "/api/playlists", t, Some(json!({ "name": "Mix" }))).await;
        assert_eq!(status, StatusCode::CREATED);
        let pid = playlist["id"].as_str().unwrap().to_string();
        let (_, playlist) = call(&app, Method::POST, &format!("/api/playlists/{}/entries", pid), t,
            Some(json!({ "trackIds": [id, "other"] }))).await;
        let first = playlist["entries"][0]["entryId"].as_str().unwrap().to_string();
        let (_, playlist) = call(&app, Method::PUT, &format!("/api/playlists/{}/entries/{}/position", pid, first), t,
            Some(json!({ "toIndex": 1 }))).await;
        assert_eq!(playlist["entries"][1]["trackId"], id.as_str());
        let (_, likes) = call(&app, Method::PUT, &format!("/api/likes/{}", id), t, None).await;
        assert_eq!(likes[0]["trackId"], id.as_str());
        let (_, all) = call(&app, Method::GET, "/api/collections", t, None).await;
        assert_eq!(all["playlists"].as_array().unwrap().len(), 1);
        assert_eq!(all["likes"].as_array().unwrap().len(), 1);
        let (status, _) = call(&app, Method::POST, "/api/playlists/nope/entries", t, Some(json!({ "trackIds": ["a"] }))).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // Deleting moves the file to the trash, removes empty folders, and
        // lists the song; playlists and likes keep it.
        let (status, deleted) = call(&app, Method::DELETE, &format!("/api/tracks/{}", id), t, None).await;
        assert_eq!(status, StatusCode::OK, "{}", deleted);
        assert_eq!(deleted["inTrash"], true);
        assert!(deleted["deletedAt"].as_str().unwrap().ends_with('Z'));
        assert!(trash.join(&id).join("Song.wav").is_file());
        assert!(!library.join("Artist").exists(), "empty album/artist folders are removed");
        let (_, listing) = call(&app, Method::GET, "/api/library", t, None).await;
        assert!(listing["tracks"].as_array().unwrap().is_empty());
        let (_, list) = call(&app, Method::GET, "/api/deleted-songs", t, None).await;
        assert_eq!(list[0]["id"], id.as_str());
        let (_, all) = call(&app, Method::GET, "/api/collections", t, None).await;
        assert_eq!(all["likes"].as_array().unwrap().len(), 1);

        // Restoring puts it back where it was.
        let (status, track) = call(&app, Method::POST, &format!("/api/deleted-songs/{}/restore", id), t, None).await;
        assert_eq!(status, StatusCode::OK, "{}", track);
        assert_eq!(track["uri"], "Artist/Album/Song.wav");
        assert!(library.join("Artist").join("Album").join("Song.wav").is_file());
        let (_, list) = call(&app, Method::GET, "/api/deleted-songs", t, None).await;
        assert!(list.as_array().unwrap().is_empty());

        // Purging after the retention period keeps the song on the list.
        call(&app, Method::DELETE, &format!("/api/tracks/{}", id), t, None).await;
        state.db.with(|db| db.execute("UPDATE deleted_songs SET deleted_at_ms = 0", [])).unwrap();
        assert_eq!(crate::trash::purge(&state).unwrap(), 1);
        assert!(!trash.join(&id).exists());
        let (_, list) = call(&app, Method::GET, "/api/deleted-songs", t, None).await;
        assert_eq!(list[0]["inTrash"], false);
        let (status, _) = call(&app, Method::POST, &format!("/api/deleted-songs/{}/restore", id), t, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // Forgetting takes it off the list.
        let (status, _) = call(&app, Method::DELETE, &format!("/api/deleted-songs/{}", id), t, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (_, list) = call(&app, Method::GET, "/api/deleted-songs", t, None).await;
        assert!(list.as_array().unwrap().is_empty());

        // A library moving here from peer sync brings its deleted list: no
        // files, and sending it twice adds nothing the second time.
        let moved = json!({ "songs": [
            { "id": "gone1", "title": "Gone", "sourceId": "local", "uri": "/music/Gone.flac",
              "deletedAt": "2026-11-01T10:00:00.000Z", "inTrash": true },
            { "id": "gone2", "title": "Also gone", "sourceId": "local", "uri": "x", "deletedAt": "not a date" },
            { "title": "No id" },
        ] });
        let (status, body) = call(&app, Method::POST, "/api/deleted-songs/import", t, Some(moved.clone())).await;
        assert_eq!(status, StatusCode::OK, "{}", body);
        assert_eq!(body["added"], 2);
        let (_, body) = call(&app, Method::POST, "/api/deleted-songs/import", t, Some(moved)).await;
        assert_eq!(body["added"], 0);

        let (_, list) = call(&app, Method::GET, "/api/deleted-songs", t, None).await;
        let list = list.as_array().unwrap();
        assert_eq!(list.len(), 2);
        let gone = list.iter().find(|song| song["id"] == "gone1").unwrap();
        assert_eq!(gone["deletedAt"], "2026-11-01T10:00:00.000Z");
        assert_eq!(gone["inTrash"], false);
        assert!(gone.get("trashUri").is_none());

        let _ = std::fs::remove_dir_all(&library);
    }

    /// A 1×1 PNG.
    const PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
        0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
        0x42, 0x60, 0x82,
    ];

    #[tokio::test(flavor = "multi_thread")]
    async fn live_events_reach_devices_and_covers_keep_ids() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message as WsMessage;

        let (app, state) = app();
        let (device_id, token) = pair(&app, &state, "Desktop").await;
        let t = Some(token.as_str());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = app.clone();
        tokio::spawn(async move { axum::serve(listener, server).await });
        let url = format!("ws://{}/api/events", address);

        // A wrong token is refused.
        let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        socket.send(WsMessage::Text(json!({ "token": "nope" }).to_string().into())).await.unwrap();
        let reply = socket.next().await.unwrap().unwrap();
        assert!(reply.to_text().unwrap().contains("unauthorized"));

        let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        socket.send(WsMessage::Text(json!({ "token": token }).to_string().into())).await.unwrap();
        let ready: Value = serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ready["type"], "ready");

        type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

        async fn next_event(socket: &mut Socket) -> Value {
            loop {
                let message = tokio::time::timeout(std::time::Duration::from_secs(5), socket.next())
                    .await
                    .expect("an event")
                    .unwrap()
                    .unwrap();
                if let WsMessage::Text(text) = message {
                    let event = serde_json::from_str::<Value>(&text).unwrap();
                    // Devices coming and going aren't what these checks are about.
                    if event["type"] != "presence" {
                        return event;
                    }
                }
            }
        }

        // A playlist change reaches the device, saying who made it.
        call(&app, Method::POST, "/api/playlists", t, Some(json!({ "name": "Live" }))).await;
        let event = next_event(&mut socket).await;
        assert_eq!(event["type"], "collections");
        assert_eq!(event["payload"]["by"], device_id.as_str());

        // A cover change keeps the song's id and is announced.
        let root = state.config.library_dir.clone();
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("Song.wav"), wav(9)).unwrap();
        state.start_library();

        let event = loop {
            let event = next_event(&mut socket).await;
            if event["type"] == "library" && event["payload"]["trackCount"] == 1 { break event; }
        };
        assert_eq!(event["payload"]["scanning"], false);
        let id = call(&app, Method::GET, "/api/library", t, None).await.1["tracks"][0]["id"].as_str().unwrap().to_string();

        let request = Request::put(format!("/api/tracks/{}/cover", id))
            .header(header::AUTHORIZATION, format!("Bearer {}", token))
            .header(header::CONTENT_TYPE, "image/png")
            .body(Body::from(PNG.to_vec())).unwrap();
        let (status, _, body) = raw(&app, request).await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let track: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(track["id"], id.as_str(), "a cover change keeps the id");

        let event = loop {
            let event = next_event(&mut socket).await;
            if event["type"] == "cover" { break event; }
        };
        assert_eq!(event["payload"]["trackId"], id.as_str());

        let artwork = Request::get(format!("/api/tracks/{}/artwork", id))
            .header(header::AUTHORIZATION, format!("Bearer {}", token))
            .body(Body::empty()).unwrap();
        let (status, headers, bytes) = raw(&app, artwork).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "image/png");
        assert_eq!(bytes, PNG, "the new cover is served");

        // Not an image: refused with the reason.
        let request = Request::put(format!("/api/tracks/{}/cover", id))
            .header(header::AUTHORIZATION, format!("Bearer {}", token))
            .body(Body::from(b"GIF89a".to_vec())).unwrap();
        let (status, _, _) = raw(&app, request).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sockets_waiting_to_sign_in_are_capped() {
        use futures_util::{SinkExt, StreamExt};
        use std::sync::atomic::Ordering;
        use tokio_tungstenite::tungstenite::Message as WsMessage;

        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = app.clone();
        tokio::spawn(async move { axum::serve(listener, server).await });
        let url = format!("ws://{}/api/events", address);

        state.pending_sockets.store(crate::events::MAX_PENDING_SOCKETS, Ordering::SeqCst);
        let refused = tokio_tungstenite::connect_async(&url).await;
        assert!(refused.is_err(), "refused while full");

        // Signing in frees the place.
        state.pending_sockets.store(crate::events::MAX_PENDING_SOCKETS - 1, Ordering::SeqCst);
        let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        socket.send(WsMessage::Text(json!({ "token": token }).to_string().into())).await.unwrap();
        let ready = socket.next().await.unwrap().unwrap();
        assert!(ready.to_text().unwrap().contains("ready"));
        assert_eq!(state.pending_sockets.load(Ordering::SeqCst), crate::events::MAX_PENDING_SOCKETS - 1);

        // An oversized sign-in message ends the connection.
        state.pending_sockets.store(0, Ordering::SeqCst);
        let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let _ = socket.send(WsMessage::Text("x".repeat(64 * 1024).into())).await;
        let reply = socket.next().await;
        assert!(!matches!(reply, Some(Ok(WsMessage::Text(ref t))) if t.contains("ready")));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn now_playing_remote_control_and_history() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message as WsMessage;

        let (app, state) = app();
        let (a_id, a_token) = pair(&app, &state, "Desktop").await;
        let (b_id, b_token) = pair(&app, &state, "Laptop").await;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = app.clone();
        tokio::spawn(async move { axum::serve(listener, server).await });

        // A is offline: commands to it are refused.
        let (status, body) = call(&app, Method::POST, &format!("/api/devices/{}/commands", a_id), Some(&b_token), Some(json!({ "kind": "pause" }))).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{}", body);

        let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{}/api/events", address)).await.unwrap();
        socket.send(WsMessage::Text(json!({ "token": a_token }).to_string().into())).await.unwrap();

        type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

        /// The next event of type `wanted`, skipping others.
        async fn next_of(socket: &mut Socket, wanted: &str) -> Value {
            loop {
                let message = tokio::time::timeout(std::time::Duration::from_secs(5), socket.next())
                    .await
                    .unwrap_or_else(|_| panic!("no {} event", wanted))
                    .unwrap()
                    .unwrap();
                if let WsMessage::Text(text) = message {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    if event["type"] == wanted {
                        return event;
                    }
                }
            }
        }

        next_of(&mut socket, "ready").await;

        // B reports playing; A hears it.
        let playing = json!({ "trackId": "t1", "playing": true, "position": 12.5, "queue": { "trackIds": ["t1", "t2"], "index": 0 } });
        let (status, _) = call(&app, Method::PUT, "/api/playback", Some(&b_token), Some(playing.clone())).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let event = next_of(&mut socket, "playback").await;
        assert_eq!(event["payload"]["deviceId"], b_id.as_str());
        assert_eq!(event["payload"]["deviceName"], "Laptop");
        assert_eq!(event["payload"]["state"]["position"], 12.5);

        // B controls A, which is online now.
        let (status, _) = call(&app, Method::POST, &format!("/api/devices/{}/commands", a_id), Some(&b_token), Some(json!({ "kind": "seek", "position": 30.0 }))).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let event = next_of(&mut socket, "command").await;
        assert_eq!(event["payload"]["target"], a_id.as_str());
        assert_eq!(event["payload"]["from"], b_id.as_str());
        assert_eq!(event["payload"]["command"], json!({ "kind": "seek", "position": 30.0 }));
        let (status, _) = call(&app, Method::POST, &format!("/api/devices/{}/commands", a_id), Some(&b_token), Some(json!({ "kind": "seek", "position": -1 }))).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        let unknown = Request::post(format!("/api/devices/{}/commands", a_id))
            .header(header::AUTHORIZATION, format!("Bearer {}", b_token))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "kind": "explode" }).to_string()))
            .unwrap();
        let (status, _, _) = raw(&app, unknown).await;
        assert!(status.is_client_error(), "unknown commands are refused");

        // Everyone sees who's playing what, and who's online.
        let (_, devices) = call(&app, Method::GET, "/api/playback", Some(&a_token), None).await;
        let find = |id: &str| devices.as_array().unwrap().iter().find(|d| d["deviceId"] == id).unwrap().clone();
        assert_eq!(find(&a_id)["online"], true);
        assert_eq!(find(&a_id)["current"], true);
        assert_eq!(find(&a_id)["state"], Value::Null);
        assert_eq!(find(&b_id)["online"], false);
        assert_eq!(find(&b_id)["state"], playing);

        // Listening history, newest first, with the device's name. A song
        // played again moves to the top instead of appearing twice.
        for track in ["t1", "t2", "t1", "t3", "t2"] {
            let (status, _) = call(&app, Method::POST, "/api/history", Some(&b_token), Some(json!({ "trackId": track }))).await;
            assert_eq!(status, StatusCode::NO_CONTENT);
        }
        next_of(&mut socket, "history").await;
        let (_, history) = call(&app, Method::GET, "/api/history?limit=10", Some(&a_token), None).await;
        let plays: Vec<_> = history.as_array().unwrap().iter().map(|p| p["trackId"].clone()).collect();
        assert_eq!(plays, [json!("t2"), json!("t3"), json!("t1")]);
        assert_eq!(history[0]["deviceName"], "Laptop");

        // Leaving makes A offline again, for everyone.
        drop(socket);
        for _ in 0..50 {
            if !state.presence.is_online(&a_id) { break; }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(!state.presence.is_online(&a_id));
    }

    fn urlencode(value: &str) -> String {
        value
            .bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
                _ => format!("%{:02X}", b),
            })
            .collect()
    }
}
