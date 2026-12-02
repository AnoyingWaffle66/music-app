//! Deezer track search, lookups and previews: the primary online source.
//!
//! Deezer's public API needs no key and allows 50 requests per 5 seconds, so
//! requests are only lightly paced. It reports most errors, quota included,
//! as HTTP 200 with an `{"error": {...}}` body. Search results are already
//! relevance-ranked; we only demote variants the user didn't ask for and drop
//! near-duplicates. Album details (track number, genre, release date) aren't
//! in search results and are fetched when a track is downloaded.

use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use reqwest::StatusCode;
use serde::{de::DeserializeOwned, Deserialize};
use tokio::{sync::Mutex, time::Instant};

use super::{
    musicbrainz::core_title,
    text::{normalize, unexpected_markers},
    track::{OnlineArtist, OnlineRelease, OnlineSource, OnlineTrack, RecordingDetails},
    OnlineError,
};

const API_BASE: &str = "https://api.deezer.com";
const USER_AGENT: &str = concat!("MusicPlayer/", env!("CARGO_PKG_VERSION"));

/// 50 requests per 5 seconds, with a little headroom.
const MIN_REQUEST_INTERVAL: Duration = Duration::from_millis(110);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const RETRY_BACKOFF: &[Duration] = &[
    Duration::from_millis(500),
    Duration::from_millis(1500),
    Duration::from_millis(3000),
];

const SEARCH_LIMIT: &str = "50";
const MIN_QUERY_CHARS: usize = 2;
/// Longer queries are cut so a pasted paragraph can't become a huge request.
const MAX_QUERY_CHARS: usize = 200;
const MATCH_LENGTH_TOLERANCE_MS: u64 = 5000;
/// Same song on several albums/compilations: same title and artist, lengths
/// within this.
const DUPLICATE_LENGTH_TOLERANCE_MS: u64 = 2000;

/// Prefix that keeps Deezer ids apart from MusicBrainz ids in `recording_id`.
pub const ID_PREFIX: &str = "deezer:";

// ------------------------------------------------------------
// API response shapes (only the fields we use)
// ------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ApiError {
    #[serde(default)]
    code: Option<i64>,
    #[serde(default)]
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SearchResponse {
    #[serde(default)]
    data: Vec<ApiTrack>,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiArtist {
    id: i64,
    name: String,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiContributor {
    id: i64,
    name: String,
    #[serde(default)]
    role: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiAlbumRef {
    id: i64,
    title: String,
    #[serde(default)]
    cover_medium: Option<String>,
    #[serde(default)]
    cover_xl: Option<String>,
    #[serde(default)]
    release_date: Option<String>,
}

/// A track from search results or a `/track/<id>` lookup. Lookups also fill
/// in the ISRC, position and release date.
#[derive(Debug, Clone, Deserialize)]
struct ApiTrack {
    id: i64,
    title: String,
    #[serde(default)]
    duration: Option<u64>,
    #[serde(default)]
    explicit_lyrics: Option<bool>,
    #[serde(default)]
    preview: Option<String>,
    artist: ApiArtist,
    #[serde(default)]
    album: Option<ApiAlbumRef>,
    #[serde(default)]
    isrc: Option<String>,
    #[serde(default)]
    track_position: Option<u32>,
    #[serde(default)]
    disk_number: Option<u32>,
    #[serde(default)]
    release_date: Option<String>,
    #[serde(default)]
    contributors: Vec<ApiContributor>,
}

#[derive(Debug, Deserialize)]
struct ApiGenre {
    name: String,
}

#[derive(Debug, Deserialize, Default)]
struct ApiGenres {
    #[serde(default)]
    data: Vec<ApiGenre>,
}

#[derive(Debug, Deserialize)]
struct ApiAlbum {
    #[serde(default)]
    nb_tracks: Option<u32>,
    #[serde(default)]
    release_date: Option<String>,
    #[serde(default)]
    record_type: Option<String>,
    #[serde(default)]
    artist: Option<ApiArtist>,
    #[serde(default)]
    genres: Option<ApiGenres>,
    #[serde(default)]
    cover_xl: Option<String>,
    #[serde(default)]
    cover_big: Option<String>,
}

/// What a download adds to a search result.
pub struct CompletedTrack {
    pub track: OnlineTrack,
    pub details: RecordingDetails,
    /// Largest first.
    pub cover_urls: Vec<String>,
}

// ------------------------------------------------------------
// Client
// ------------------------------------------------------------

pub struct Deezer {
    http: reqwest::Client,
    last_request: Mutex<Option<Instant>>,
    search_generation: AtomicU64,
}

impl Deezer {
    pub fn new() -> Result<Self, OnlineError> {
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|error| OnlineError::Other(format!("HTTP client: {}", error)))?;

        Ok(Self {
            http,
            last_request: Mutex::new(None),
            search_generation: AtomicU64::new(0),
        })
    }

    async fn wait_turn(&self, still_wanted: &impl Fn() -> bool) -> bool {
        let mut last = self.last_request.lock().await;

        if !still_wanted() {
            return false;
        }

        if let Some(previous) = *last {
            tokio::time::sleep_until(previous + MIN_REQUEST_INTERVAL).await;
        }

        *last = Some(Instant::now());
        still_wanted()
    }

    /// `Ok(None)` when Deezer says the item doesn't exist.
    async fn get_json<T: DeserializeOwned>(
        &self,
        path: &str,
        params: &[(&str, &str)],
        still_wanted: impl Fn() -> bool,
    ) -> Result<Option<T>, OnlineError> {
        let url = format!("{}/{}", API_BASE, path);
        let mut attempt = 0;

        loop {
            if !self.wait_turn(&still_wanted).await {
                return Err(OnlineError::Superseded);
            }

            let outcome = self.request(&url, params).await;

            match outcome {
                Err(Failure::Retryable(message)) if attempt < RETRY_BACKOFF.len() => {
                    eprintln!("Deezer: {} (retrying)", message);
                    tokio::time::sleep(RETRY_BACKOFF[attempt]).await;
                    attempt += 1;
                }
                Err(Failure::Retryable(_)) => {
                    return Err(OnlineError::Busy("Deezer is busy. Try again in a moment.".into()))
                }
                Err(Failure::NotFound) => return Ok(None),
                Err(Failure::Fatal(error)) => return Err(error),
                Ok(value) => return Ok(Some(value)),
            }
        }
    }

    async fn request<T: DeserializeOwned>(&self, url: &str, params: &[(&str, &str)]) -> Result<T, Failure> {
        let response = match self.http.get(url).query(params).send().await {
            Ok(response) => response,
            Err(error) if error.is_timeout() || error.is_connect() => {
                return Err(Failure::Retryable(error.to_string()))
            }
            Err(error) => return Err(Failure::Fatal(error.into())),
        };

        match response.status() {
            status if status.is_success() => {}
            StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE | StatusCode::BAD_GATEWAY => {
                return Err(Failure::Retryable(format!("HTTP {}", response.status())))
            }
            status => return Err(Failure::Fatal(OnlineError::Other(format!("Deezer returned {}", status)))),
        }

        let body: serde_json::Value = response
            .json()
            .await
            .map_err(|error| Failure::Fatal(OnlineError::Other(format!("Unexpected Deezer response: {}", error))))?;

        parse_body(body)
    }

    /// Tracks matching `query`, best first. A search that is overtaken by a
    /// newer one fails with `OnlineError::Superseded`.
    pub async fn search(&self, query: &str) -> Result<Vec<OnlineTrack>, OnlineError> {
        let generation = self.search_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let trimmed = query.split_whitespace().collect::<Vec<_>>().join(" ");

        if trimmed.chars().count() < MIN_QUERY_CHARS {
            return Ok(Vec::new());
        }

        let q: String = trimmed.chars().take(MAX_QUERY_CHARS).collect();
        let response: SearchResponse = self
            .get_json("search", &[("q", q.as_str()), ("limit", SEARCH_LIMIT)], || {
                self.search_generation.load(Ordering::SeqCst) == generation
            })
            .await?
            .unwrap_or(SearchResponse { data: Vec::new() });

        Ok(arrange(response.data.into_iter().map(to_online_track).collect(), query))
    }

    /// The Deezer track a track from another service (Spotify) refers to: by
    /// ISRC first, then by title and artist. Only accepts a result whose
    /// length is within `MATCH_LENGTH_TOLERANCE_MS` when both are known.
    pub async fn find_recording(
        &self,
        title: &str,
        artist: &str,
        isrc: Option<&str>,
        length_ms: Option<u64>,
    ) -> Result<Option<OnlineTrack>, OnlineError> {
        let length_ok = |track: &OnlineTrack| match (track.length_ms, length_ms) {
            (Some(a), Some(b)) => a.abs_diff(b) <= MATCH_LENGTH_TOLERANCE_MS,
            _ => true,
        };

        let isrc: Option<String> = isrc
            .map(|isrc| isrc.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_uppercase())
            .filter(|isrc| isrc.len() == 12);

        if let Some(isrc) = isrc {
            let found: Option<ApiTrack> = self.get_json(&format!("track/isrc:{}", isrc), &[], || true).await?;

            if let Some(track) = found.map(to_online_track).filter(length_ok) {
                return Ok(Some(track));
            }
        }

        let core = core_title(title);
        let clean = |text: &str| text.replace(['"', '\\'], " ");
        let q = format!("artist:\"{}\" track:\"{}\"", clean(artist), clean(&core));

        let response: Option<SearchResponse> = self
            .get_json("search", &[("q", q.as_str()), ("limit", "25")], || true)
            .await?;

        Ok(response
            .map(|response| response.data)
            .unwrap_or_default()
            .into_iter()
            .map(to_online_track)
            .filter(|track| unexpected_markers(&track.title, title).is_empty())
            .find(length_ok))
    }

    /// Fills in what search results lack (ISRC, track number, album artist,
    /// release date, genre) and lists the cover URLs to try. Falls back to
    /// what `track` already has when a lookup fails.
    pub async fn complete(&self, track: &OnlineTrack) -> CompletedTrack {
        let mut track = track.clone();
        let mut details = RecordingDetails::default();
        let mut cover_urls = Vec::new();

        let Some(id) = deezer_id(&track.recording_id) else {
            return CompletedTrack { track, details, cover_urls };
        };

        let album_id = track.release.as_ref().map(|release| release.id.clone());
        let album_path = album_id.as_ref().map(|id| format!("album/{}", id));
        let track_path = format!("track/{}", id);

        let (lookup, album) = tokio::join!(
            self.get_json::<ApiTrack>(&track_path, &[], || true),
            async {
                match &album_path {
                    Some(path) => self.get_json::<ApiAlbum>(path, &[], || true).await,
                    None => Ok(None),
                }
            },
        );

        let lookup = lookup.unwrap_or_else(|error| {
            eprintln!("Deezer track details unavailable: {}", error);
            None
        });
        let album = album.unwrap_or_else(|error| {
            eprintln!("Deezer album details unavailable: {}", error);
            None
        });

        if let Some(lookup) = &lookup {
            track.isrc = non_empty(lookup.isrc.clone()).or(track.isrc);
        }

        if let Some(release) = track.release.as_mut() {
            if let Some(lookup) = &lookup {
                release.track_number = lookup.track_position.or(release.track_number);
                release.disc_number = lookup.disk_number.or(release.disc_number);
                release.date = valid_date(lookup.release_date.clone()).or(release.date.take());
            }

            if let Some(album) = &album {
                release.track_count = album.nb_tracks.or(release.track_count);
                release.album_artist = album.artist.as_ref().map(|artist| artist.name.clone()).or(release.album_artist.take());
                release.primary_type = album.record_type.as_deref().map(record_type).or(release.primary_type.take());
                release.date = release.date.take().or_else(|| valid_date(album.release_date.clone()));
            }
        }

        if let Some(album) = album {
            details.genre = album.genres.unwrap_or_default().data.into_iter().next().map(|genre| genre.name);
            cover_urls.extend(album.cover_xl.into_iter().chain(album.cover_big));
        }

        if let Some(xl) = lookup.and_then(|lookup| lookup.album).and_then(|album| album.cover_xl) {
            cover_urls.push(xl);
        }
        if let Some(small) = &track.cover_url {
            cover_urls.push(small.clone());
        }
        let mut seen = std::collections::HashSet::new();
        cover_urls.retain(|url| !url.is_empty() && seen.insert(url.clone()));

        CompletedTrack { track, details, cover_urls }
    }

    /// A fresh preview URL (they're signed and expire), or None when the
    /// track has none.
    pub async fn preview_url(&self, recording_id: &str) -> Result<Option<String>, OnlineError> {
        let Some(id) = deezer_id(recording_id) else {
            return Ok(None);
        };

        let track: Option<ApiTrack> = self.get_json(&format!("track/{}", id), &[], || true).await?;
        Ok(track.and_then(|track| non_empty(track.preview)))
    }
}

enum Failure {
    Retryable(String),
    NotFound,
    Fatal(OnlineError),
}

/// Deezer answers errors with HTTP 200 and `{"error": {"code": …}}`.
/// Codes: 4 quota, 700 service busy, 800 no data.
fn parse_body<T: DeserializeOwned>(body: serde_json::Value) -> Result<T, Failure> {
    if let Some(error) = body.get("error") {
        let error: ApiError = serde_json::from_value(error.clone()).unwrap_or(ApiError { code: None, message: None });
        let message = error.message.unwrap_or_else(|| "unknown error".into());

        return Err(match error.code {
            Some(4) | Some(700) => Failure::Retryable(message),
            Some(800) => Failure::NotFound,
            _ => Failure::Fatal(OnlineError::Other(format!("Deezer: {}", message))),
        });
    }

    serde_json::from_value(body)
        .map_err(|error| Failure::Fatal(OnlineError::Other(format!("Unexpected Deezer response: {}", error))))
}

/// The numeric Deezer id in a `recording_id`, if it's a Deezer one.
pub fn deezer_id(recording_id: &str) -> Option<&str> {
    recording_id
        .strip_prefix(ID_PREFIX)
        .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit() || c == '-'))
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// Deezer uses "0000-00-00" for unknown dates.
fn valid_date(value: Option<String>) -> Option<String> {
    non_empty(value).filter(|date| !date.starts_with("0000"))
}

fn record_type(kind: &str) -> String {
    match kind {
        "album" => "Album".into(),
        "single" => "Single".into(),
        "ep" => "EP".into(),
        "compile" => "Compilation".into(),
        other => other.to_string(),
    }
}

fn to_online_track(track: ApiTrack) -> OnlineTrack {
    // Lookups list featured artists too; search results only the main one.
    let mut artists: Vec<OnlineArtist> = track
        .contributors
        .iter()
        .filter(|c| c.role.as_deref().map_or(true, |role| role.eq_ignore_ascii_case("main")))
        .map(|c| OnlineArtist { id: c.id.to_string(), name: c.name.clone() })
        .collect();

    if !artists.iter().any(|a| a.id == track.artist.id.to_string()) {
        artists.insert(0, OnlineArtist { id: track.artist.id.to_string(), name: track.artist.name.clone() });
    }

    let artist_credit = artists.iter().map(|a| a.name.as_str()).collect::<Vec<_>>().join(", ");

    let release = track.album.as_ref().map(|album| OnlineRelease {
        id: album.id.to_string(),
        title: album.title.clone(),
        release_group_id: None,
        date: valid_date(track.release_date.clone()).or_else(|| valid_date(album.release_date.clone())),
        track_number: track.track_position,
        track_count: None,
        disc_number: track.disk_number,
        album_artist: None,
        primary_type: None,
    });

    OnlineTrack {
        source: OnlineSource::Deezer,
        recording_id: format!("{}{}", ID_PREFIX, track.id),
        title: track.title,
        artist_credit,
        artists,
        disambiguation: track.explicit_lyrics.unwrap_or(false).then(|| "explicit".to_string()),
        length_ms: track.duration.filter(|d| *d > 0).map(|d| d * 1000),
        isrc: non_empty(track.isrc),
        cover_url: track.album.as_ref().and_then(|album| non_empty(album.cover_medium.clone())),
        release,
        preview_url: non_empty(track.preview),
    }
}

/// Keeps Deezer's relevance order, but moves versions the query didn't ask
/// for (live, remix, karaoke…) after the rest and drops near-duplicates
/// (the same song on an album and on compilations).
fn arrange(tracks: Vec<OnlineTrack>, query: &str) -> Vec<OnlineTrack> {
    let (wanted, variants): (Vec<_>, Vec<_>) = tracks
        .into_iter()
        .partition(|track| unexpected_markers(&track.title, query).is_empty());

    let mut kept: Vec<OnlineTrack> = Vec::new();

    for track in wanted.into_iter().chain(variants) {
        let duplicate = kept.iter().any(|other| {
            normalize(&other.title) == normalize(&track.title)
                && normalize(&other.artist_credit) == normalize(&track.artist_credit)
                && other.disambiguation == track.disambiguation
                && match (other.length_ms, track.length_ms) {
                    (Some(a), Some(b)) => a.abs_diff(b) <= DUPLICATE_LENGTH_TOLERANCE_MS,
                    _ => true,
                }
        });

        if !duplicate {
            kept.push(track);
        }
    }

    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEARCH_JSON: &str = r#"{
        "data": [
            {
                "id": 1, "title": "Creep (Live)", "duration": 250, "explicit_lyrics": false,
                "preview": "https://cdn/1.mp3",
                "artist": {"id": 399, "name": "Radiohead"},
                "album": {"id": 10, "title": "Live", "cover_medium": "https://img/10/250x250.jpg"}
            },
            {
                "id": 2, "title": "Creep", "duration": 238, "explicit_lyrics": true,
                "preview": "https://cdn/2.mp3",
                "artist": {"id": 399, "name": "Radiohead"},
                "album": {"id": 11, "title": "Pablo Honey", "cover_medium": "https://img/11/250x250.jpg"}
            },
            {
                "id": 3, "title": "Creep", "duration": 239, "explicit_lyrics": true, "preview": "",
                "artist": {"id": 399, "name": "Radiohead"},
                "album": {"id": 12, "title": "Best Of", "cover_medium": ""}
            }
        ],
        "total": 3
    }"#;

    fn search_results(query: &str) -> Vec<OnlineTrack> {
        let body: serde_json::Value = serde_json::from_str(SEARCH_JSON).unwrap();
        let Ok(response) = parse_body::<SearchResponse>(body) else { panic!("parse failed") };
        arrange(response.data.into_iter().map(to_online_track).collect(), query)
    }

    #[test]
    fn maps_search_results() {
        let results = search_results("radiohead creep");
        let creep = &results[0];

        assert_eq!(creep.source, OnlineSource::Deezer);
        assert_eq!(creep.recording_id, "deezer:2");
        assert_eq!(creep.title, "Creep");
        assert_eq!(creep.artist_credit, "Radiohead");
        assert_eq!(creep.length_ms, Some(238_000));
        assert_eq!(creep.disambiguation.as_deref(), Some("explicit"));
        assert_eq!(creep.preview_url.as_deref(), Some("https://cdn/2.mp3"));
        assert_eq!(creep.cover_url.as_deref(), Some("https://img/11/250x250.jpg"));
        assert_eq!(creep.release.as_ref().unwrap().id, "11");
        assert_eq!(creep.release.as_ref().unwrap().title, "Pablo Honey");
    }

    #[test]
    fn demotes_unrequested_variants_and_drops_duplicates() {
        let results = search_results("radiohead creep");
        let ids: Vec<_> = results.iter().map(|t| t.recording_id.as_str()).collect();
        assert_eq!(ids, ["deezer:2", "deezer:1"]);

        let live = search_results("radiohead creep live");
        assert_eq!(live[0].recording_id, "deezer:1");
    }

    #[test]
    fn parses_error_bodies() {
        let quota = serde_json::json!({"error": {"type": "Exception", "message": "Quota limit exceeded", "code": 4}});
        assert!(matches!(parse_body::<SearchResponse>(quota), Err(Failure::Retryable(_))));

        let missing = serde_json::json!({"error": {"type": "DataException", "message": "no data", "code": 800}});
        assert!(matches!(parse_body::<ApiTrack>(missing), Err(Failure::NotFound)));

        let other = serde_json::json!({"error": {"type": "ParameterException", "message": "bad", "code": 500}});
        assert!(matches!(parse_body::<ApiTrack>(other), Err(Failure::Fatal(_))));
    }

    #[test]
    fn lookup_lists_featured_artists() {
        let body = serde_json::json!({
            "id": 5, "title": "Stay", "duration": 141, "isrc": "USUM72105936",
            "track_position": 1, "disk_number": 1, "release_date": "2021-07-09",
            "artist": {"id": 1, "name": "The Kid LAROI"},
            "contributors": [
                {"id": 1, "name": "The Kid LAROI", "role": "Main"},
                {"id": 2, "name": "Justin Bieber", "role": "Main"}
            ],
            "album": {"id": 9, "title": "Stay", "release_date": "0000-00-00"}
        });
        let Ok(track) = parse_body::<ApiTrack>(body) else { panic!("parse failed") };
        let track = to_online_track(track);

        assert_eq!(track.artist_credit, "The Kid LAROI, Justin Bieber");
        assert_eq!(track.isrc.as_deref(), Some("USUM72105936"));
        let release = track.release.unwrap();
        assert_eq!(release.track_number, Some(1));
        assert_eq!(release.date.as_deref(), Some("2021-07-09"));
    }

    #[test]
    fn recognizes_deezer_ids() {
        assert_eq!(deezer_id("deezer:3135556"), Some("3135556"));
        assert_eq!(deezer_id("deezer:"), None);
        assert_eq!(deezer_id("deezer:../x"), None);
        assert_eq!(deezer_id("8f3471b5-7e6a-48da-86a9-c1c07a0f47ae"), None);
    }

    /// `cargo test print_live_deezer_results -- --ignored --nocapture`
    #[tokio::test]
    #[ignore = "network"]
    async fn print_live_deezer_results() {
        let deezer = Deezer::new().unwrap();

        for query in ["radiohead creep", "florence and the machine dog days", "AC/DC thunderstruck", "yoasobi アイドル"] {
            let results = deezer.search(query).await.unwrap();
            println!("\n{query} ({} results)", results.len());

            for track in results.iter().take(3) {
                println!("  {} — {} [{:?}] preview: {}", track.title, track.artist_credit, track.disambiguation, track.preview_url.is_some());
            }
        }

        let by_isrc = deezer.find_recording("Creep", "Radiohead", Some("GBAYE9200070"), None).await.unwrap();
        println!("\nisrc match: {:?}", by_isrc.as_ref().map(|t| (&t.title, &t.artist_credit)));

        let by_name = deezer.find_recording("Come Together - Remastered 2009", "The Beatles", None, Some(259_000)).await.unwrap();
        println!("name match: {:?}", by_name.as_ref().map(|t| (&t.title, &t.artist_credit)));

        if let Some(track) = by_name {
            let completed = deezer.complete(&track).await;
            println!("completed: {:#?}\ngenre: {:?}\ncovers: {:?}", completed.track.release, completed.details.genre, completed.cover_urls);
        }
    }
}
