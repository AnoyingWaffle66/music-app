//! MusicBrainz recording search, ranking and lookups.
//!
//! MusicBrainz allows ~1 request per second per client and frequently answers
//! 503 when the server as a whole is busy, so every request goes through one
//! serialized rate limiter and 503s are retried with backoff. Searches carry a
//! generation number: once a newer search starts, older ones give up instead
//! of spending the shared request budget on results nobody will see.

use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::{sync::Mutex, time::Instant};

use super::{
    text::{normalize, unexpected_markers, variant_markers, word_coverage, words},
    OnlineError,
};

const API_BASE: &str = "https://musicbrainz.org/ws/2";
const COVER_ART_BASE: &str = "https://coverartarchive.org";

/// MusicBrainz asks clients to identify themselves. There's deliberately no
/// personal contact address here; add a project URL if one exists.
const USER_AGENT: &str = concat!("MusicPlayer/", env!("CARGO_PKG_VERSION"), " ( self-hosted music player )");

const MIN_REQUEST_INTERVAL: Duration = Duration::from_millis(1100);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Backoff before each retry of a 503/429. The rate limiter's interval comes
/// on top of these.
const RETRY_BACKOFF: &[Duration] = &[
    Duration::from_millis(1000),
    Duration::from_millis(2000),
    Duration::from_millis(4000),
];

/// MusicBrainz's maximum page size. Ranking needs the whole page because the
/// studio recording is often buried under live versions and bootlegs.
const SEARCH_PAGE_SIZE: u32 = 100;
const MAX_RESULTS: usize = 50;
const MIN_QUERY_CHARS: usize = 2;

// ------------------------------------------------------------
// Results sent to the frontend
// ------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineArtist {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineRelease {
    pub id: String,
    pub title: String,
    pub release_group_id: Option<String>,
    /// "YYYY", "YYYY-MM" or "YYYY-MM-DD", as precise as MusicBrainz knows.
    pub date: Option<String>,
    pub track_number: Option<u32>,
    pub track_count: Option<u32>,
    pub disc_number: Option<u32>,
    pub album_artist: Option<String>,
    pub primary_type: Option<String>,
}

/// One search result: a MusicBrainz recording plus the release chosen to
/// represent it (album, track number, artwork).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineTrack {
    pub recording_id: String,
    pub title: String,
    /// Display string with MusicBrainz's join phrases ("A feat. B").
    pub artist_credit: String,
    pub artists: Vec<OnlineArtist>,
    /// Tells versions apart, e.g. "explicit", "clean", "radio edit".
    pub disambiguation: Option<String>,
    pub length_ms: Option<u64>,
    pub isrc: Option<String>,
    pub release: Option<OnlineRelease>,
    /// Small thumbnail for result rows. May 404 when the album has no art.
    pub cover_url: Option<String>,
}

/// Extra details fetched once, when a track is downloaded.
#[derive(Debug, Clone, Default)]
pub struct RecordingDetails {
    pub genre: Option<String>,
    pub first_release_date: Option<String>,
}

// ------------------------------------------------------------
// API response shapes (only the fields we use)
// ------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct SearchResponse {
    #[serde(default)]
    recordings: Vec<ApiRecording>,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiArtistRef {
    id: String,
    name: String,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiArtistCredit {
    name: String,
    #[serde(default)]
    joinphrase: Option<String>,
    artist: ApiArtistRef,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiReleaseGroup {
    id: String,
    #[serde(rename = "primary-type", default)]
    primary_type: Option<String>,
    #[serde(rename = "secondary-types", default)]
    secondary_types: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiTrack {
    #[serde(default)]
    number: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiMedium {
    #[serde(default)]
    position: Option<u32>,
    #[serde(rename = "track-count", default)]
    track_count: Option<u32>,
    #[serde(default)]
    track: Vec<ApiTrack>,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiRelease {
    id: String,
    title: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    date: Option<String>,
    #[serde(rename = "release-group", default)]
    release_group: Option<ApiReleaseGroup>,
    #[serde(default)]
    media: Vec<ApiMedium>,
    #[serde(rename = "artist-credit", default)]
    artist_credit: Vec<ApiArtistCredit>,
}

#[derive(Debug, Clone, Deserialize)]
struct ApiRecording {
    id: String,
    #[serde(default)]
    score: Option<u32>,
    title: String,
    #[serde(default)]
    length: Option<u64>,
    #[serde(default)]
    disambiguation: Option<String>,
    #[serde(rename = "artist-credit", default)]
    artist_credit: Vec<ApiArtistCredit>,
    #[serde(default)]
    releases: Vec<ApiRelease>,
    #[serde(default)]
    isrcs: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ApiGenre {
    name: String,
    #[serde(default)]
    count: u32,
}

#[derive(Debug, Deserialize)]
struct LookupResponse {
    #[serde(default)]
    genres: Vec<ApiGenre>,
    #[serde(rename = "first-release-date", default)]
    first_release_date: Option<String>,
}

// ------------------------------------------------------------
// Client
// ------------------------------------------------------------

pub struct MusicBrainz {
    http: reqwest::Client,
    /// When the last request was sent. Held across the wait so requests are
    /// strictly serialized.
    last_request: Mutex<Option<Instant>>,
    search_generation: AtomicU64,
}

impl MusicBrainz {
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

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    /// Waits for the next request slot. Returns false, without using the
    /// slot, if `still_wanted` says the caller no longer needs it.
    async fn wait_turn(&self, still_wanted: &impl Fn() -> bool) -> bool {
        let mut last = self.last_request.lock().await;

        if !still_wanted() {
            return false;
        }

        if let Some(previous) = *last {
            tokio::time::sleep_until(previous + MIN_REQUEST_INTERVAL).await;
        }

        if !still_wanted() {
            return false;
        }

        *last = Some(Instant::now());
        true
    }

    async fn get_json<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        params: &[(&str, &str)],
        still_wanted: impl Fn() -> bool,
    ) -> Result<T, OnlineError> {
        let url = format!("{}/{}", API_BASE, path);
        let mut attempt = 0;

        loop {
            if !self.wait_turn(&still_wanted).await {
                return Err(OnlineError::Superseded);
            }

            let response = self
                .http
                .get(&url)
                .query(params)
                .query(&[("fmt", "json")])
                .header(reqwest::header::ACCEPT, "application/json")
                .send()
                .await;

            let retryable = match &response {
                Ok(response) => matches!(
                    response.status(),
                    StatusCode::SERVICE_UNAVAILABLE | StatusCode::TOO_MANY_REQUESTS
                ),
                Err(error) => error.is_timeout() || error.is_connect(),
            };

            if retryable && attempt < RETRY_BACKOFF.len() {
                tokio::time::sleep(RETRY_BACKOFF[attempt]).await;
                attempt += 1;
                continue;
            }

            let response = response.map_err(OnlineError::from)?;

            return match response.status() {
                status if status.is_success() => response
                    .json::<T>()
                    .await
                    .map_err(|error| OnlineError::Other(format!("Unexpected MusicBrainz response: {}", error))),
                StatusCode::SERVICE_UNAVAILABLE | StatusCode::TOO_MANY_REQUESTS => Err(OnlineError::Busy(
                    "MusicBrainz is busy. Try again in a moment.".into(),
                )),
                status => Err(OnlineError::Other(format!("MusicBrainz returned {}", status))),
            };
        }
    }

    /// Searches recordings and returns them ranked best-first. A search that
    /// is overtaken by a newer one fails with `OnlineError::Superseded`.
    pub async fn search(&self, query: &str) -> Result<Vec<OnlineTrack>, OnlineError> {
        let generation = self.search_generation.fetch_add(1, Ordering::SeqCst) + 1;

        let Some(lucene) = build_query(query) else {
            return Ok(Vec::new());
        };

        let limit = SEARCH_PAGE_SIZE.to_string();
        let response: SearchResponse = self
            .get_json(
                "recording",
                &[("query", lucene.as_str()), ("limit", limit.as_str())],
                || self.search_generation.load(Ordering::SeqCst) == generation,
            )
            .await?;

        Ok(rank(response.recordings, query)
            .into_iter()
            .take(MAX_RESULTS)
            .map(to_online_track)
            .collect())
    }

    /// Genre and first release date for one recording. Never superseded.
    pub async fn recording_details(&self, recording_id: &str) -> Result<RecordingDetails, OnlineError> {
        let response: LookupResponse = self
            .get_json(&format!("recording/{}", recording_id), &[("inc", "genres")], || true)
            .await?;

        let genre = response
            .genres
            .into_iter()
            .max_by_key(|genre| genre.count)
            .map(|genre| title_case(&genre.name));

        Ok(RecordingDetails {
            genre,
            first_release_date: response.first_release_date.filter(|date| !date.is_empty()),
        })
    }
}

impl MusicBrainz {
    /// Finds the recording a track from another service (Spotify) refers to:
    /// by ISRC first, then by title and artist. Only accepts a result whose
    /// length is within `MATCH_LENGTH_TOLERANCE_MS` when both lengths are
    /// known. Unlike `search`, this is never superseded, so imports and
    /// interactive searches don't cancel each other.
    pub async fn find_recording(
        &self,
        title: &str,
        artist: &str,
        isrc: Option<&str>,
        length_ms: Option<u64>,
    ) -> Result<Option<OnlineTrack>, OnlineError> {
        let core_title = core_title(title);
        let reference = format!("{} {}", title, artist);

        if let Some(isrc) = isrc.map(sanitize_isrc).filter(|isrc| isrc.len() == 12) {
            let found = self.find_with(&format!("isrc:{}", isrc), &reference, length_ms).await?;

            if found.is_some() {
                return Ok(found);
            }
        }

        let title_words = words(&core_title);
        let artist_words = words(artist);

        if title_words.is_empty() {
            return Ok(None);
        }

        let mut query = format!("recording:({})", title_words.join(" AND "));

        if !artist_words.is_empty() {
            query.push_str(&format!(" AND artist:({})", artist_words.join(" AND ")));
        }

        self.find_with(&query, &format!("{} {}", core_title, artist), length_ms).await
    }

    async fn find_with(
        &self,
        lucene: &str,
        reference: &str,
        length_ms: Option<u64>,
    ) -> Result<Option<OnlineTrack>, OnlineError> {
        let response: SearchResponse = self
            .get_json("recording", &[("query", lucene), ("limit", "50")], || true)
            .await?;

        Ok(rank(response.recordings, reference)
            .into_iter()
            .find(|recording| match (recording.length, length_ms) {
                (Some(a), Some(b)) => a.abs_diff(b) <= MATCH_LENGTH_TOLERANCE_MS,
                _ => true,
            })
            .map(to_online_track))
    }
}

const MATCH_LENGTH_TOLERANCE_MS: u64 = 5000;

fn sanitize_isrc(isrc: &str) -> String {
    isrc.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_uppercase()
}

/// Spotify titles carry suffixes MusicBrainz titles don't: "Song - Remastered
/// 2011", "Song (feat. X)". Drops those so the title search can match.
/// Variant suffixes ("- Live", "(Remix)") are kept: they're a different
/// recording.
pub(crate) fn core_title(title: &str) -> String {
    let mut core = title.to_string();

    if let Some((head, tail)) = core.split_once(" - ") {
        if variant_markers(tail).is_empty() {
            core = head.to_string();
        }
    }

    let mut out = String::with_capacity(core.len());
    let mut rest = core.as_str();

    while let Some(start) = rest.find(['(', '[']) {
        let close = if rest[start..].starts_with('(') { ')' } else { ']' };
        let Some(len) = rest[start..].find(close) else { break };
        let inner = &rest[start + 1..start + len];
        let lower = inner.to_lowercase();
        let droppable = ["feat", "ft.", "with ", "remaster", "explicit"]
            .iter()
            .any(|word| lower.contains(word));

        out.push_str(&rest[..start]);
        if !droppable {
            out.push_str(&rest[start..start + len + 1]);
        }
        rest = &rest[start + len + 1..];
    }

    out.push_str(rest);

    let trimmed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() { title.trim().to_string() } else { trimmed }
}

/// MusicBrainz genres are lowercase ("alternative rock").
fn title_case(text: &str) -> String {
    text.split(' ')
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().chain(chars).collect(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

// ------------------------------------------------------------
// Query building and ranking
// ------------------------------------------------------------

/// A plain query only searches recording titles ("radiohead creep" finds
/// covers titled "Creep (Radiohead)"). Instead, require every word to appear
/// in the title, the artist or the release. `words()` keeps only letters and
/// digits, so nothing needs Lucene escaping, and lowercase "and"/"or" aren't
/// operators.
pub(crate) fn build_query(query: &str) -> Option<String> {
    if query.trim().chars().count() < MIN_QUERY_CHARS {
        return None;
    }

    let terms = words(query);

    if terms.is_empty() {
        return None;
    }

    Some(
        terms
            .iter()
            .map(|t| format!("(recording:{t} OR artist:{t} OR release:{t})"))
            .collect::<Vec<_>>()
            .join(" AND "),
    )
}

fn credit_string(credits: &[ApiArtistCredit]) -> String {
    credits
        .iter()
        .map(|credit| format!("{}{}", credit.name, credit.joinphrase.as_deref().unwrap_or("")))
        .collect()
}

/// Official releases that aren't compilations, live albums, soundtracks etc.
/// The studio recording of a song appears on many of these; bootlegs and
/// live takes appear on few or none.
fn is_canonical(release: &ApiRelease) -> bool {
    release.status.as_deref() == Some("Official")
        && release
            .release_group
            .as_ref()
            .is_some_and(|group| group.secondary_types.is_empty())
}

fn track_number(release: &ApiRelease) -> Option<u32> {
    release
        .media
        .first()
        .and_then(|medium| medium.track.first())
        .and_then(|track| track.number.as_deref())
        .and_then(|number| number.trim().parse().ok())
}

fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|value| !value.is_empty())
}

/// The release used for the album, track number and artwork: canonical
/// releases first, then Album over EP over Single, then releases with plain
/// numeric track numbers (CD/digital rather than vinyl "A2"), then earliest.
fn pick_release(recording: &ApiRecording) -> Option<&ApiRelease> {
    let canonical: Vec<&ApiRelease> = recording.releases.iter().filter(|r| is_canonical(r)).collect();
    let candidates: Vec<&ApiRelease> = if canonical.is_empty() {
        recording.releases.iter().collect()
    } else {
        canonical
    };

    candidates.into_iter().min_by_key(|release| {
        let type_rank = match release
            .release_group
            .as_ref()
            .and_then(|group| group.primary_type.as_deref())
        {
            Some("Album") => 0,
            Some("EP") => 1,
            Some("Single") => 2,
            _ => 3,
        };

        let date = non_empty(&release.date).map(String::from);

        (type_rank, track_number(release).is_none(), date.is_none(), date)
    })
}

struct Ranked {
    /// 0 when every query word is in the title or artist; release-only
    /// matches ("Diva" for "beyonce halo", via the single "Halo") sort after.
    tier: u8,
    score: f64,
    recording: ApiRecording,
}

fn rank(recordings: Vec<ApiRecording>, query: &str) -> Vec<ApiRecording> {
    let mut ranked: Vec<Ranked> = recordings
        .into_iter()
        .filter(|recording| {
            let text = format!(
                "{} {}",
                recording.title,
                recording.disambiguation.as_deref().unwrap_or("")
            );
            unexpected_markers(&text, query).is_empty()
        })
        .map(|recording| {
            let canonical = recording.releases.iter().filter(|r| is_canonical(r)).count();
            let score = canonical as f64 * 10.0
                + recording.score.unwrap_or(0) as f64 / 10.0
                + if recording.isrcs.is_empty() { 0.0 } else { 5.0 }
                + if recording.length.is_some() { 2.0 } else { 0.0 };

            let searchable = format!("{} {}", recording.title, credit_string(&recording.artist_credit));
            let tier = if word_coverage(query, &searchable) >= 1.0 { 0 } else { 1 };

            Ranked { tier, score, recording }
        })
        .collect();

    ranked.sort_by(|a, b| a.tier.cmp(&b.tier).then(b.score.total_cmp(&a.score)));

    // Remasters and re-entries of the same song are separate recordings with
    // near-identical lengths; keep the best-ranked one.
    let mut kept: Vec<ApiRecording> = Vec::new();

    for Ranked { recording, .. } in ranked {
        let duplicate = kept.iter().any(|other| {
            normalize(&other.title) == normalize(&recording.title)
                && normalize(&credit_string(&other.artist_credit))
                    == normalize(&credit_string(&recording.artist_credit))
                && other.disambiguation == recording.disambiguation
                && match (other.length, recording.length) {
                    (Some(a), Some(b)) => a.abs_diff(b) <= 2000,
                    _ => true,
                }
        });

        if !duplicate {
            kept.push(recording);
        }
    }

    kept
}

fn to_online_track(recording: ApiRecording) -> OnlineTrack {
    let artist_credit = credit_string(&recording.artist_credit);

    let release = pick_release(&recording).map(|release| {
        let medium = release.media.first();
        let album_artist = (!release.artist_credit.is_empty()).then(|| credit_string(&release.artist_credit));

        OnlineRelease {
            id: release.id.clone(),
            title: release.title.clone(),
            release_group_id: release.release_group.as_ref().map(|group| group.id.clone()),
            date: non_empty(&release.date).map(String::from),
            track_number: track_number(release),
            track_count: medium.and_then(|medium| medium.track_count),
            disc_number: medium.and_then(|medium| medium.position),
            album_artist,
            primary_type: release.release_group.as_ref().and_then(|group| group.primary_type.clone()),
        }
    });

    let cover_url = release
        .as_ref()
        .and_then(|release| release.release_group_id.as_ref())
        .map(|id| cover_url(id, Some(250)));

    OnlineTrack {
        recording_id: recording.id,
        title: recording.title,
        artist_credit,
        artists: recording
            .artist_credit
            .iter()
            .map(|credit| OnlineArtist {
                id: credit.artist.id.clone(),
                name: credit.artist.name.clone(),
            })
            .collect(),
        disambiguation: non_empty(&recording.disambiguation).map(String::from),
        length_ms: recording.length,
        isrc: recording.isrcs.into_iter().next(),
        release,
        cover_url,
    }
}

/// Cover Art Archive front cover for a release group. Release groups resolve
/// far more often than individual releases. `size` is 250, 500 or 1200;
/// `None` is the original upload.
pub fn cover_url(release_group_id: &str, size: Option<u32>) -> String {
    match size {
        Some(size) => format!("{}/release-group/{}/front-{}", COVER_ART_BASE, release_group_id, size),
        None => format!("{}/release-group/{}/front", COVER_ART_BASE, release_group_id),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn core_title_drops_spotify_suffixes() {
        assert_eq!(core_title("Come Together - Remastered 2009"), "Come Together");
        assert_eq!(core_title("Stay (feat. Justin Bieber)"), "Stay");
        assert_eq!(core_title("Creep - Live"), "Creep - Live");
        assert_eq!(core_title("Old Town Road (Remix)"), "Old Town Road (Remix)");
        assert_eq!(core_title("(feat. X)"), "(feat. X)");
    }

    fn credit(name: &str) -> ApiArtistCredit {
        ApiArtistCredit {
            name: name.into(),
            joinphrase: None,
            artist: ApiArtistRef { id: format!("id-{name}"), name: name.into() },
        }
    }

    fn release(title: &str, kind: &str, secondary: &[&str], date: &str, number: &str) -> ApiRelease {
        ApiRelease {
            id: format!("rel-{title}-{date}-{number}"),
            title: title.into(),
            status: Some("Official".into()),
            date: Some(date.into()),
            release_group: Some(ApiReleaseGroup {
                id: format!("rg-{title}"),
                primary_type: Some(kind.into()),
                secondary_types: secondary.iter().map(|s| s.to_string()).collect(),
            }),
            media: vec![ApiMedium {
                position: Some(1),
                track_count: Some(12),
                track: vec![ApiTrack { number: Some(number.into()) }],
            }],
            artist_credit: Vec::new(),
        }
    }

    fn recording(title: &str, artist: &str, disambiguation: &str, releases: Vec<ApiRelease>) -> ApiRecording {
        ApiRecording {
            id: format!("rec-{title}-{disambiguation}"),
            score: Some(100),
            title: title.into(),
            length: Some(237_000),
            disambiguation: (!disambiguation.is_empty()).then(|| disambiguation.into()),
            artist_credit: vec![credit(artist)],
            releases,
            isrcs: Vec::new(),
        }
    }

    #[test]
    fn query_requires_every_word_somewhere() {
        assert_eq!(
            build_query("AC/DC").unwrap(),
            "(recording:ac OR artist:ac OR release:ac) AND (recording:dc OR artist:dc OR release:dc)"
        );
        assert!(build_query("a").is_none());
        assert!(build_query("  !! ").is_none());
    }

    #[test]
    fn studio_recording_beats_live_takes_and_release_only_matches() {
        let album = || release("Pablo Honey", "Album", &[], "1993", "2");
        let studio = recording("Creep", "Radiohead", "", vec![album(), album(), album()]);
        let live = recording("Creep", "Radiohead", "live, 1994: Roskilde", vec![release("Bootleg", "Album", &["Live"], "1994", "1")]);
        // Matches "creep" only through its release title.
        let b_side = recording("Lurgee", "Radiohead", "", vec![album(), album(), album(), album(), album()]);

        let ranked = rank(vec![live, b_side, studio], "radiohead creep");

        assert_eq!(ranked[0].title, "Creep");
        assert!(ranked.iter().all(|r| r.disambiguation.as_deref() != Some("live, 1994: Roskilde")));
        assert_eq!(ranked[1].title, "Lurgee");
    }

    #[test]
    fn live_results_are_kept_when_asked_for() {
        let live = recording("Creep", "Radiohead", "live", vec![]);
        assert_eq!(rank(vec![live], "radiohead creep live").len(), 1);
    }

    #[test]
    fn near_duplicate_recordings_are_merged() {
        let mut a = recording("Creep", "Radiohead", "", vec![release("Pablo Honey", "Album", &[], "1993", "2")]);
        let mut b = recording("Creep", "Radiohead", "", vec![]);
        a.id = "a".into();
        b.id = "b".into();
        b.length = Some(238_500);

        let ranked = rank(vec![b, a], "creep");

        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].id, "a");
    }

    #[test]
    fn release_pick_prefers_album_then_numeric_track_then_earliest() {
        let rec = recording(
            "Creep",
            "Radiohead",
            "",
            vec![
                release("Creep", "Single", &[], "1992", "1"),
                release("Pablo Honey", "Album", &[], "1993", "A2"),
                release("Pablo Honey", "Album", &[], "2009", "2"),
                release("Pablo Honey", "Album", &[], "", "2"),
                release("Best Of", "Album", &["Compilation"], "1990", "1"),
            ],
        );

        let picked = pick_release(&rec).unwrap();

        assert_eq!(picked.title, "Pablo Honey");
        assert_eq!(picked.date.as_deref(), Some("2009"));
    }
}
