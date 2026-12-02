//! The HTTP API, under `/api`. Everything except `health` and `pair` needs a
//! paired device's token (see `auth.rs`).

mod collections;
mod devices;
mod files;
mod info;
mod library;
mod pairing;
mod settings;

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
        .route("/api/devices", get(devices::list))
        .route("/api/devices/current", patch(devices::rename_current))
        .route("/api/devices/{id}", delete(devices::remove))
        .route("/api/settings", get(settings::get).patch(settings::update))
        .route("/api/fs/dirs", get(files::list_dirs))
        .route("/api/library", get(library::list))
        .route("/api/library/status", get(library::status))
        .route("/api/library/scan", post(library::scan))
        .route(
            "/api/library/files",
            put(library::upload).layer(DefaultBodyLimit::max(library::MAX_UPLOAD_BYTES)),
        )
        .route("/api/tracks/{id}/file", get(library::file))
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
        .route("/api/track-ids/replace", post(collections::replace_track_ids))
        .route("/api/deleted-songs", get(collections::deleted))
        .route("/api/deleted-songs/{id}", delete(collections::forget))
        .route("/api/deleted-songs/{id}/restore", post(collections::restore))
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
            data_dir: std::env::temp_dir(),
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
    async fn everything_else_needs_a_paired_device() {
        let (app, _) = app();

        for uri in ["/api/info", "/api/devices", "/api/settings", "/api/fs/dirs"] {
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

    #[tokio::test]
    async fn too_many_wrong_codes_cancel_all_codes() {
        let (app, state) = app();
        let (code, _) = auth::create_pairing_code(&state).unwrap();

        let mut last = StatusCode::OK;
        for _ in 0..pairing::MAX_FAILED_ATTEMPTS {
            let wrong = json!({ "code": "ZZZZ-ZZZZ", "deviceName": "x" });
            last = call(&app, Method::POST, "/api/pair", None, Some(wrong)).await.0;
        }
        assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);

        // The real code was cancelled too.
        let (status, _) =
            call(&app, Method::POST, "/api/pair", None, Some(json!({ "code": code, "deviceName": "x" }))).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn settings_round_trip_with_field_errors() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;

        let (status, body) = call(&app, Method::GET, "/api/settings", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["maxConcurrentDownloads"], 2);

        let (status, body) =
            call(&app, Method::PATCH, "/api/settings", Some(&token), Some(json!({ "trashRetentionDays": 0 }))).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body["error"]["field"], "trashRetentionDays");

        let (status, body) =
            call(&app, Method::PATCH, "/api/settings", Some(&token), Some(json!({ "trashRetentionDays": 7 }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["trashRetentionDays"], 7);
    }

    #[tokio::test]
    async fn folder_browser_lists_subfolders() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;

        let root = std::env::temp_dir().join(format!("fs-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("Music")).unwrap();
        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::write(root.join("file.txt"), b"").unwrap();

        let uri = format!("/api/fs/dirs?path={}", urlencode(&root.to_string_lossy()));
        let (status, body) = call(&app, Method::GET, &uri, Some(&token), None).await;
        assert_eq!(status, StatusCode::OK, "{}", body);
        let names: Vec<_> = body["entries"].as_array().unwrap().iter().map(|e| e["name"].clone()).collect();
        assert_eq!(names, vec![json!("Music")]);
        assert!(body["parent"].is_string());

        let (status, body) = call(&app, Method::GET, "/api/fs/dirs", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(!body["entries"].as_array().unwrap().is_empty());

        std::fs::remove_dir_all(root).unwrap();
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

        let root = std::env::temp_dir().join(format!("library-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("Artist")).unwrap();
        std::fs::write(root.join("Artist").join("Song.wav"), wav(7)).unwrap();

        // No library yet: scanning is refused.
        let (status, _) = call(&app, Method::POST, "/api/library/scan", Some(&token), None).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

        let (status, body) = call(&app, Method::PATCH, "/api/settings", Some(&token),
            Some(json!({ "libraryPath": root.to_string_lossy(), "watchLibrary": false }))).await;
        assert_eq!(status, StatusCode::OK, "{}", body);

        // Setting the folder starts a scan; wait for it.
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
    async fn playlists_likes_and_deleted_songs_over_http() {
        let (app, state) = app();
        let (_, token) = pair(&app, &state, "Desktop").await;
        let t = Some(token.as_str());

        let root = std::env::temp_dir().join(format!("trash-test-{}", uuid::Uuid::new_v4()));
        let trash = root.join("trash");
        std::fs::create_dir_all(root.join("lib").join("Artist").join("Album")).unwrap();
        std::fs::create_dir_all(&trash).unwrap();
        std::fs::write(root.join("lib").join("Artist").join("Album").join("Song.wav"), wav(5)).unwrap();

        let (status, _) = call(&app, Method::PATCH, "/api/settings", t, Some(json!({
            "libraryPath": root.join("lib").to_string_lossy(),
            "watchLibrary": false,
            "trashPath": trash.to_string_lossy(),
        }))).await;
        assert_eq!(status, StatusCode::OK);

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
        assert!(!root.join("lib").join("Artist").exists(), "empty album/artist folders are removed");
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
        assert!(root.join("lib").join("Artist").join("Album").join("Song.wav").is_file());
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

        std::fs::remove_dir_all(root).unwrap();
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
