//! music-core for the phone, over JNI.
//!
//! Kotlin (`expo.modules.musiccore.NativeCore`) calls [`init`] once, then
//! [`call`] with a method name and JSON arguments. Every call blocks until
//! it's done, so Kotlin makes them from a background thread; the answer is
//! JSON: `{"ok": value}` or `{"err": error}`, the error shaped as on the
//! desktop (`{kind, message}` for online and Spotify errors, else a string).
//!
//! Progress (downloads, re-downloads) and requests the phone has to carry
//! out (opening the Spotify login) reach Kotlin through the listener's
//! `onEvent(name, json)`.

mod audio;
mod peer;

use std::{
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};

use jni::{
    objects::{GlobalRef, JClass, JObject, JString, JValue},
    sys::jstring,
    JNIEnv, JavaVM,
};
use music_core::{
    library,
    online::{
        DownloadUpdate, OnlineService, OnlineSource, OnlineTrack, RedownloadUpdate, ToolPaths, DOWNLOAD_EVENT,
        REDOWNLOAD_EVENT,
    },
    spotify::{SpotifyClient, TrackSource},
    track::Track,
    user_data,
};
use serde::Deserialize;
use serde_json::{json, Value};

/// The user id of the phone's own playlists and likes, as on the desktop.
const LOCAL_USER_ID: &str = "local";

struct Core {
    runtime: tokio::runtime::Runtime,
    online: Arc<OnlineService>,
    spotify: SpotifyClient,
    cache_dir: PathBuf,
    data_dir: PathBuf,
    users_dir: PathBuf,
    events: Events,
    /// Syncing with the person's other devices, once started.
    peer: Mutex<Option<music_peer::Node>>,
}

static CORE: OnceLock<Core> = OnceLock::new();

/// Sends events to the Kotlin listener from any thread.
#[derive(Clone)]
struct Events {
    vm: Arc<JavaVM>,
    listener: Arc<GlobalRef>,
}

impl Events {
    fn emit(&self, name: &str, payload: &impl serde::Serialize) {
        let Ok(payload) = serde_json::to_string(payload) else {
            return;
        };

        let Ok(mut env) = self.vm.attach_current_thread_as_daemon() else {
            return;
        };

        let sent = (|| -> jni::errors::Result<()> {
            let name = env.new_string(name)?;
            let payload = env.new_string(payload)?;
            env.call_method(
                self.listener.as_obj(),
                "onEvent",
                "(Ljava/lang/String;Ljava/lang/String;)V",
                &[JValue::Object(&name), JValue::Object(&payload)],
            )?;
            Ok(())
        })();

        if sent.is_err() {
            let _ = env.exception_clear();
        }
    }
}

/// What Kotlin passes to `init`: folders, and how to run the bundled yt-dlp.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
    data_dir: PathBuf,
    cache_dir: PathBuf,
    /// The Python that runs yt-dlp (`libpython.so`).
    ytdlp_program: PathBuf,
    /// The yt-dlp script and the options the bundle needs.
    ytdlp_args: Vec<String>,
    ytdlp_env: Vec<(String, String)>,
    /// `--js-runtimes quickjs:<path>` when QuickJS ships with the app.
    js_runtime_args: Vec<String>,
}

fn create(setup: Setup, events: Events) -> Result<Core, String> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("music-core")
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;

    let tools = ToolPaths {
        ytdlp: setup.ytdlp_program,
        prefix_args: setup.ytdlp_args,
        env: setup.ytdlp_env,
        js_runtime_args: setup.js_runtime_args,
    };

    // Building reqwest clients needs no runtime, but configure() does.
    let online = OnlineService::with_tools(tools, setup.cache_dir.join("downloads"))?;
    let spotify = SpotifyClient::new(setup.data_dir.join("spotify.json"))?;
    audio::init(&setup.data_dir);

    Ok(Core {
        runtime,
        online: Arc::new(online),
        spotify,
        cache_dir: setup.cache_dir,
        users_dir: setup.data_dir.join("users"),
        data_dir: setup.data_dir,
        events,
        peer: Mutex::new(None),
    })
}

fn arg<T: serde::de::DeserializeOwned>(args: &Value, key: &str) -> Result<T, Value> {
    serde_json::from_value(args.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|error| json!(format!("Bad argument {}: {}", key, error)))
}

fn ok(value: impl serde::Serialize) -> Result<Value, Value> {
    serde_json::to_value(value).map_err(|error| json!(error.to_string()))
}

fn err(error: impl serde::Serialize) -> Value {
    serde_json::to_value(error).unwrap_or_else(|_| json!("error"))
}

fn dispatch(core: &Core, method: &str, args: Value) -> Result<Value, Value> {
    let online = &core.online;
    let spotify = &core.spotify;

    if let Some(answer) = peer::dispatch(core, method, &args) {
        return answer;
    }
    if let Some(answer) = audio::dispatch(method, &args) {
        return answer;
    }

    match method {
        // Library
        "scanMusicFolder" => {
            let path: String = arg(&args, "path")?;
            let index = core.cache_dir.join("library-index.json");
            let tracks: Vec<Track> = library::scan_music_folder(path, index).map_err(err)?;
            ok(tracks)
        }
        "artwork" => {
            let path: String = arg(&args, "path")?;
            let cover = library::extract_and_cache_artwork(PathBuf::from(path), core.cache_dir.join("artwork"))
                .map_err(err)?;
            ok(cover)
        }

        // Playlists and likes: `<data>/users/local/library.json`, as on the desktop.
        "readUserLibrary" => {
            let path = user_data::user_library_path(&core.users_dir, LOCAL_USER_ID).map_err(err)?;
            ok(user_data::read_user_library(&path).map_err(err)?)
        }
        "writeUserLibrary" => {
            let contents: String = arg(&args, "contents")?;
            let path = user_data::user_library_path(&core.users_dir, LOCAL_USER_ID).map_err(err)?;
            ok(user_data::write_user_library(&path, &contents).map_err(err)?)
        }

        // Online search and downloads
        "configure" => {
            let naming_template: Option<String> = arg(&args, "namingTemplate")?;
            let max_concurrent: Option<usize> = arg(&args, "maxConcurrent")?;
            core.runtime.block_on(async {
                online.configure(naming_template, max_concurrent.unwrap_or(2), false)
            });
            ok(())
        }
        "search" => {
            let query: String = arg(&args, "query")?;
            let source: Option<OnlineSource> = arg(&args, "source")?;
            ok(core.runtime.block_on(online.search(&query, "local", source)).map_err(err)?)
        }
        "match" => {
            let title: String = arg(&args, "title")?;
            let artist: String = arg(&args, "artist")?;
            let isrc: Option<String> = arg(&args, "isrc")?;
            let length_ms: Option<u64> = arg(&args, "lengthMs")?;
            let found = core
                .runtime
                .block_on(online.find_recording(&title, &artist, isrc.as_deref(), length_ms))
                .map_err(err)?;
            ok(found)
        }
        "previewUrl" => {
            let recording_id: String = arg(&args, "recordingId")?;
            ok(core.runtime.block_on(online.preview_url(&recording_id)).map_err(err)?)
        }
        "toolsStatus" => ok(core.runtime.block_on(online.tools_status())),
        "startDownload" => {
            let track: OnlineTrack = arg(&args, "track")?;
            let music_folder: String = arg(&args, "musicFolder")?;
            let source_url: Option<String> = arg(&args, "sourceUrl")?;
            let events = core.events.clone();
            let _guard = core.runtime.enter();
            let job = online
                .start_download(track, music_folder.into(), source_url, move |update: DownloadUpdate| {
                    events.emit(DOWNLOAD_EVENT, &update)
                })
                .map_err(err)?;
            ok(job)
        }
        "cancelDownload" => {
            let job_id: String = arg(&args, "jobId")?;
            ok(online.cancel_download(&job_id))
        }
        "setDownloadsPaused" => {
            let paused: bool = arg(&args, "paused")?;
            online.set_downloads_paused(paused);
            ok(paused)
        }
        "redownloadPrepare" => {
            let track_id: String = arg(&args, "trackId")?;
            let path: String = arg(&args, "path")?;
            let url: String = arg(&args, "url")?;
            let music_folder: String = arg(&args, "musicFolder")?;
            let events = core.events.clone();
            let emit = move |update: RedownloadUpdate| events.emit(REDOWNLOAD_EVENT, &update);
            core.runtime
                .block_on(online.redownload_prepare(track_id, path.as_ref(), &url, music_folder.as_ref(), emit))
                .map_err(err)?;
            ok(())
        }
        "redownloadCommit" => {
            let track_id: String = arg(&args, "trackId")?;
            let path: String = arg(&args, "path")?;
            // The phone points playlists and likes at the new id through its
            // store, which holds the document in memory.
            let result = core
                .runtime
                .block_on(online.redownload_commit(track_id, PathBuf::from(path)))
                .map_err(err)?;
            ok(result)
        }
        "cancelRedownload" => {
            let track_id: String = arg(&args, "trackId")?;
            ok(online.cancel_redownload(&track_id))
        }

        // Spotify
        "spotifyStatus" => ok(core.runtime.block_on(spotify.status()).map_err(err)?),
        "spotifyConnect" | "spotifyAuthorize" => {
            let client_id: String = arg(&args, "clientId")?;
            let events = core.events.clone();
            // The phone opens the login page; Spotify then redirects to the
            // loopback port music-core listens on.
            let open = move |url: &str| {
                events.emit("open-url", &url);
                Ok(())
            };

            if method == "spotifyConnect" {
                ok(core.runtime.block_on(spotify.connect(client_id, open)).map_err(err)?)
            } else {
                ok(core.runtime.block_on(spotify.authorize(client_id, open)).map_err(err)?)
            }
        }
        "spotifyCancelConnect" => {
            spotify.cancel_connect();
            ok(())
        }
        "spotifyDisconnect" => ok(core.runtime.block_on(spotify.disconnect()).map_err(err)?),
        "spotifyLibrary" => ok(core.runtime.block_on(spotify.library()).map_err(err)?),
        "spotifyTracks" => {
            let source: TrackSource = arg(&args, "source")?;
            ok(core.runtime.block_on(spotify.tracks(source)).map_err(err)?)
        }

        _ => Err(json!(format!("Unknown method {}", method))),
    }
}

fn answer(result: Result<Value, Value>) -> String {
    match result {
        Ok(value) => json!({ "ok": value }),
        Err(error) => json!({ "err": error }),
    }
    .to_string()
}

fn to_jstring(env: &mut JNIEnv, text: String) -> jstring {
    env.new_string(text).map(|string| string.into_raw()).unwrap_or(std::ptr::null_mut())
}

/// `NativeCore.init(setupJson, listener)`: returns `{"ok": null}` or an error.
/// Calling it again keeps the first setup.
#[no_mangle]
pub extern "system" fn Java_expo_modules_musiccore_NativeCore_init<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    setup: JString<'local>,
    listener: JObject<'local>,
) -> jstring {
    let result = (|| -> Result<Value, Value> {
        if CORE.get().is_some() {
            return Ok(Value::Null);
        }

        let setup: String = env.get_string(&setup).map_err(err_string)?.into();
        let setup: Setup = serde_json::from_str(&setup).map_err(err_string)?;
        let events = Events {
            vm: Arc::new(env.get_java_vm().map_err(err_string)?),
            listener: Arc::new(env.new_global_ref(listener).map_err(err_string)?),
        };

        let core = create(setup, events).map_err(|error| json!(error))?;
        let _ = CORE.set(core);
        Ok(Value::Null)
    })();

    to_jstring(&mut env, answer(result))
}

/// `NativeCore.call(method, argsJson)`: blocks until done.
#[no_mangle]
pub extern "system" fn Java_expo_modules_musiccore_NativeCore_call<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    method: JString<'local>,
    args: JString<'local>,
) -> jstring {
    let result = (|| -> Result<Value, Value> {
        let method: String = env.get_string(&method).map_err(err_string)?.into();
        let args: String = env.get_string(&args).map_err(err_string)?.into();
        let args: Value = serde_json::from_str(&args).map_err(err_string)?;
        let core = CORE.get().ok_or_else(|| json!("music-core isn't initialised"))?;

        // A panic must not unwind into the JVM.
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| dispatch(core, &method, args)))
            .unwrap_or_else(|_| Err(json!(format!("music-core crashed in {}", method))))
    })();

    to_jstring(&mut env, answer(result))
}

fn err_string(error: impl std::fmt::Display) -> Value {
    json!(error.to_string())
}
