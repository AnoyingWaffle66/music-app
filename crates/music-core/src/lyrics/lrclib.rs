//! LRCLIB (https://lrclib.net): free, keyless synced lyrics.
//!
//! `/api/get` wants the exact title, artist, album and length (±2 s) and is
//! the reliable match; when it misses, or the album/length is unknown,
//! `/api/search` is tried and the result closest in length wins.

use std::time::Duration;

use reqwest::StatusCode;
use serde::Deserialize;

use crate::online::{core_title, OnlineError};

const API_BASE: &str = "https://lrclib.net/api";

/// LRCLIB asks clients to identify themselves. No personal contact on purpose.
const USER_AGENT: &str = concat!("MusicPlayer/", env!("CARGO_PKG_VERSION"), " ( self-hosted music player )");

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const RETRY_BACKOFF: &[Duration] = &[
    Duration::from_millis(1000),
    Duration::from_millis(2000),
    Duration::from_millis(4000),
];
/// A search result this far from the song's length is a different version.
const MAX_LENGTH_DIFFERENCE: f64 = 3.0;

/// What to look up.
#[derive(Debug, Clone, PartialEq)]
pub struct LyricsQuery {
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    /// Seconds.
    pub duration: Option<f64>,
}

/// LRCLIB's answer for a song.
#[derive(Debug, Clone, PartialEq)]
pub enum Lookup {
    Found {
        synced: Option<String>,
        plain: Option<String>,
        instrumental: bool,
    },
    NotFound,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApiLyrics {
    #[serde(default)]
    pub duration: Option<f64>,
    #[serde(default)]
    pub instrumental: bool,
    #[serde(default)]
    pub plain_lyrics: Option<String>,
    #[serde(default)]
    pub synced_lyrics: Option<String>,
}

impl ApiLyrics {
    fn has_lyrics(&self) -> bool {
        non_empty(&self.synced_lyrics).is_some() || non_empty(&self.plain_lyrics).is_some()
    }

    fn into_lookup(self) -> Lookup {
        if !self.instrumental && !self.has_lyrics() {
            return Lookup::NotFound;
        }

        Lookup::Found {
            synced: non_empty(&self.synced_lyrics),
            plain: non_empty(&self.plain_lyrics),
            instrumental: self.instrumental,
        }
    }
}

fn non_empty(text: &Option<String>) -> Option<String> {
    text.as_deref().map(str::trim).filter(|text| !text.is_empty()).map(str::to_string)
}

/// The search result to use: within a few seconds of `duration` when it's
/// known, preferring synced lyrics, then the closest length.
pub(crate) fn pick_search_result(results: Vec<ApiLyrics>, duration: Option<f64>) -> Option<ApiLyrics> {
    let difference = |result: &ApiLyrics| match (duration, result.duration) {
        (Some(wanted), Some(actual)) => (wanted - actual).abs(),
        (Some(_), None) => f64::INFINITY,
        (None, _) => 0.0,
    };

    results
        .into_iter()
        .filter(|result| result.instrumental || result.has_lyrics())
        .filter(|result| difference(result) <= MAX_LENGTH_DIFFERENCE)
        .min_by(|a, b| {
            let synced = |result: &ApiLyrics| non_empty(&result.synced_lyrics).is_none();
            synced(a)
                .cmp(&synced(b))
                .then(difference(a).total_cmp(&difference(b)))
        })
}

pub struct Lrclib {
    http: reqwest::Client,
}

impl Lrclib {
    pub fn new() -> Result<Self, reqwest::Error> {
        let http = crate::http::client_builder()
            .user_agent(USER_AGENT)
            .timeout(REQUEST_TIMEOUT)
            .build()?;

        Ok(Self { http })
    }

    /// GETs `path`: `Ok(None)` for a 404, retrying when busy or unreachable.
    async fn get<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        params: &[(&str, String)],
    ) -> Result<Option<T>, OnlineError> {
        let url = format!("{}/{}", API_BASE, path);
        let mut attempt = 0;

        loop {
            let response = self.http.get(&url).query(params).send().await;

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

            let response = response.map_err(|error| {
                OnlineError::Network(format!("Couldn't reach LRCLIB: {}", error))
            })?;

            return match response.status() {
                StatusCode::NOT_FOUND => Ok(None),
                status if status.is_success() => response
                    .json::<T>()
                    .await
                    .map(Some)
                    .map_err(|error| OnlineError::Other(format!("Unexpected LRCLIB response: {}", error))),
                StatusCode::SERVICE_UNAVAILABLE | StatusCode::TOO_MANY_REQUESTS => {
                    Err(OnlineError::Busy("LRCLIB is busy. Try again in a moment.".into()))
                }
                status => Err(OnlineError::Other(format!("LRCLIB returned {}", status))),
            };
        }
    }

    async fn search(&self, title: &str, artist: Option<&str>) -> Result<Vec<ApiLyrics>, OnlineError> {
        let mut params = vec![("track_name", title.to_string())];
        if let Some(artist) = artist {
            params.push(("artist_name", artist.to_string()));
        }

        Ok(self.get::<Vec<ApiLyrics>>("search", &params).await?.unwrap_or_default())
    }

    /// Finds lyrics for `query`. `NotFound` only when LRCLIB answered and had
    /// nothing; failures to ask are errors.
    pub async fn lookup(&self, query: &LyricsQuery) -> Result<Lookup, OnlineError> {
        let title = query.title.trim();
        let artist = query.artist.as_deref().map(str::trim).filter(|artist| !artist.is_empty());

        if title.is_empty() {
            return Ok(Lookup::NotFound);
        }

        if let (Some(artist), Some(album), Some(duration)) = (artist, query.album.as_deref(), query.duration) {
            let params = [
                ("track_name", title.to_string()),
                ("artist_name", artist.to_string()),
                ("album_name", album.to_string()),
                ("duration", format!("{}", duration.round() as u64)),
            ];

            if let Some(found) = self.get::<ApiLyrics>("get", &params).await? {
                if let lookup @ Lookup::Found { .. } = found.into_lookup() {
                    return Ok(lookup);
                }
            }
        }

        let mut titles = vec![title.to_string()];
        let core = core_title(title);
        if !core.is_empty() && core != title {
            titles.push(core);
        }

        for title in titles {
            let results = self.search(&title, artist).await?;
            if let Some(found) = pick_search_result(results, query.duration) {
                return Ok(found.into_lookup());
            }
        }

        Ok(Lookup::NotFound)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(duration: f64, synced: Option<&str>, plain: Option<&str>) -> ApiLyrics {
        ApiLyrics {
            duration: Some(duration),
            instrumental: false,
            plain_lyrics: plain.map(str::to_string),
            synced_lyrics: synced.map(str::to_string),
        }
    }

    #[test]
    fn parses_lrclib_responses() {
        let json = r#"{"id":3396226,"trackName":"I Want to Live","artistName":"Borislav Slavov",
            "albumName":"Baldur's Gate 3","duration":233,"instrumental":false,
            "plainLyrics":"I feel your breath","syncedLyrics":"[00:17.12] I feel your breath"}"#;
        let parsed: ApiLyrics = serde_json::from_str(json).unwrap();

        assert_eq!(
            parsed.into_lookup(),
            Lookup::Found {
                synced: Some("[00:17.12] I feel your breath".into()),
                plain: Some("I feel your breath".into()),
                instrumental: false,
            }
        );

        let empty: ApiLyrics =
            serde_json::from_str(r#"{"duration":100,"instrumental":false,"plainLyrics":null,"syncedLyrics":""}"#)
                .unwrap();
        assert_eq!(empty.into_lookup(), Lookup::NotFound);

        let instrumental: ApiLyrics =
            serde_json::from_str(r#"{"duration":100,"instrumental":true,"plainLyrics":null,"syncedLyrics":null}"#)
                .unwrap();
        assert!(matches!(instrumental.into_lookup(), Lookup::Found { instrumental: true, .. }));
    }

    #[test]
    fn picks_synced_results_close_in_length() {
        let results = vec![
            result(200.0, None, Some("plain, exact length")),
            result(202.0, Some("[00:01.00] synced, close"), None),
            result(260.0, Some("[00:01.00] synced, other version"), None),
        ];

        let picked = pick_search_result(results, Some(200.0)).unwrap();
        assert_eq!(picked.synced_lyrics.as_deref(), Some("[00:01.00] synced, close"));
    }

    #[test]
    fn rejects_results_of_another_length() {
        let results = vec![result(260.0, Some("[00:01.00] x"), None)];
        assert!(pick_search_result(results, Some(200.0)).is_none());

        // Unknown length: anything with lyrics will do.
        let results = vec![result(260.0, Some("[00:01.00] x"), None)];
        assert!(pick_search_result(results, None).is_some());
    }

    /// Asks the real LRCLIB: `cargo test -p music-core lrclib_live -- --ignored`.
    #[test]
    #[ignore = "network"]
    fn lrclib_live() {
        let lrclib = Lrclib::new().unwrap();
        let query = |title: &str, album: Option<&str>, duration: Option<f64>| LyricsQuery {
            title: title.into(),
            artist: Some("Radiohead".into()),
            album: album.map(str::to_string),
            duration,
        };

        // Exact match through /api/get.
        let exact = crate::online::block_on(lrclib.lookup(&query("Creep", Some("Pablo Honey"), Some(239.0)))).unwrap();
        assert!(matches!(exact, Lookup::Found { synced: Some(ref lrc), .. } if lrc.contains("angel")), "{:?}", exact);

        // A suffixed title, no album: found by searching.
        let searched =
            crate::online::block_on(lrclib.lookup(&query("Creep - Remastered 2008", None, Some(239.0)))).unwrap();
        assert!(matches!(searched, Lookup::Found { .. }), "{:?}", searched);

        let missing = crate::online::block_on(lrclib.lookup(&query("Zzqx Not A Real Song Title", None, None))).unwrap();
        assert_eq!(missing, Lookup::NotFound);
    }

    #[test]
    fn skips_results_without_lyrics() {
        let results = vec![result(200.0, None, None), result(201.0, None, Some("words"))];
        let picked = pick_search_result(results, Some(200.0)).unwrap();
        assert_eq!(picked.plain_lyrics.as_deref(), Some("words"));
    }
}
