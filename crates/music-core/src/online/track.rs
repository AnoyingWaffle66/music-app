//! The search result shape shared by every online source (Deezer,
//! MusicBrainz) and sent to the frontend.

use serde::{Deserialize, Serialize};

/// Where an `OnlineTrack` came from. Decides how its metadata and artwork are
/// completed at download time, and whether its ids are MusicBrainz ids.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OnlineSource {
    Deezer,
    /// The default so tracks saved before Deezer was added still load.
    #[default]
    Musicbrainz,
}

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
    /// MusicBrainz only.
    pub release_group_id: Option<String>,
    /// "YYYY", "YYYY-MM" or "YYYY-MM-DD", as precise as the source knows.
    pub date: Option<String>,
    pub track_number: Option<u32>,
    pub track_count: Option<u32>,
    pub disc_number: Option<u32>,
    pub album_artist: Option<String>,
    pub primary_type: Option<String>,
}

/// One search result: a recording plus the release chosen to represent it
/// (album, track number, artwork).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineTrack {
    #[serde(default)]
    pub source: OnlineSource,
    /// Unique across sources: a MusicBrainz recording id, or "deezer:<id>".
    pub recording_id: String,
    pub title: String,
    /// Display string with join phrases ("A feat. B").
    pub artist_credit: String,
    pub artists: Vec<OnlineArtist>,
    /// Tells versions apart, e.g. "explicit", "clean", "radio edit".
    pub disambiguation: Option<String>,
    pub length_ms: Option<u64>,
    pub isrc: Option<String>,
    pub release: Option<OnlineRelease>,
    /// Small thumbnail for result rows. May 404 when the album has no art.
    pub cover_url: Option<String>,
    /// A 30-second MP3 preview (Deezer only). The URL is signed and expires.
    #[serde(default)]
    pub preview_url: Option<String>,
}

/// Extra details fetched once, when a track is downloaded.
#[derive(Debug, Clone, Default)]
pub struct RecordingDetails {
    pub genre: Option<String>,
    pub first_release_date: Option<String>,
}
