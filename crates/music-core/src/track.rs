use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_key: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artist_keys: Vec<String>,
    pub genre: Option<String>,
    pub year: Option<u32>,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub duration: Option<f64>,
    /// From the file's tags; used to recognize songs already in the library.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isrc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub musicbrainz_recording_id: Option<String>,
    pub cover_art: Option<String>,
    /// Scanner artwork shared by the album's tracks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_art: Option<String>,

    pub source_id: String,
    pub uri: String,
}
