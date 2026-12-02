//! Spotify Web API response shapes and their conversion to what the
//! frontend sees.
//!
//! Spotify renamed `tracks` → `items` (and `track` → `item`) on playlist
//! endpoints in February 2026. Both spellings are accepted.

use serde::{Deserialize, Serialize};

pub const API_BASE: &str = "https://api.spotify.com/v1";

// ------------------------------------------------------------
// Sent to the frontend
// ------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyUser {
    pub id: String,
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyPlaylist {
    pub id: String,
    pub name: String,
    pub owner_name: Option<String>,
    pub image_url: Option<String>,
    pub track_count: Option<u32>,
    /// Spotify only returns the tracks of playlists the user owns or
    /// collaborates on.
    pub importable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyTrack {
    pub spotify_id: String,
    pub title: String,
    pub artists: Vec<String>,
    pub album: Option<String>,
    pub duration_ms: u64,
    pub isrc: Option<String>,
    /// When it was liked or added to the playlist (ISO 8601).
    pub added_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyLibrary {
    pub liked_count: u32,
    pub playlists: Vec<SpotifyPlaylist>,
}

// ------------------------------------------------------------
// API shapes (only the fields we use)
// ------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct Page<T> {
    #[serde(default = "Vec::new")]
    pub items: Vec<T>,
    #[serde(default)]
    pub next: Option<String>,
    #[serde(default)]
    pub total: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct ApiUser {
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ApiImage {
    url: String,
}

#[derive(Debug, Deserialize)]
struct ApiTotal {
    #[serde(default)]
    total: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct ApiPlaylist {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    owner: Option<ApiUser>,
    #[serde(default)]
    collaborative: bool,
    #[serde(default)]
    images: Option<Vec<ApiImage>>,
    #[serde(default)]
    items: Option<ApiTotal>,
    #[serde(default)]
    tracks: Option<ApiTotal>,
}

#[derive(Debug, Deserialize)]
struct ApiArtist {
    #[serde(default)]
    name: String,
}

#[derive(Debug, Deserialize)]
struct ApiAlbum {
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ApiExternalIds {
    #[serde(default)]
    isrc: Option<String>,
}

/// A track or an episode; episodes and local files are skipped.
#[derive(Debug, Deserialize)]
pub struct ApiTrack {
    #[serde(default)]
    id: Option<String>,
    #[serde(rename = "type", default)]
    kind: Option<String>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    is_local: bool,
    #[serde(default)]
    duration_ms: u64,
    #[serde(default)]
    artists: Vec<ApiArtist>,
    #[serde(default)]
    album: Option<ApiAlbum>,
    #[serde(default)]
    external_ids: Option<ApiExternalIds>,
}

#[derive(Debug, Deserialize)]
pub struct ApiItemWrapper {
    #[serde(default)]
    added_at: Option<String>,
    #[serde(default)]
    item: Option<ApiTrack>,
    #[serde(default)]
    track: Option<ApiTrack>,
}

// ------------------------------------------------------------
// Conversions
// ------------------------------------------------------------

pub fn to_playlist(playlist: ApiPlaylist, me: &str) -> SpotifyPlaylist {
    let owner_id = playlist.owner.as_ref().map(|owner| owner.id.as_str());

    SpotifyPlaylist {
        importable: owner_id == Some(me) || playlist.collaborative,
        owner_name: playlist
            .owner
            .as_ref()
            .map(|owner| owner.display_name.clone().unwrap_or_else(|| owner.id.clone())),
        image_url: playlist.images.and_then(|images| images.into_iter().next()).map(|image| image.url),
        track_count: playlist.items.or(playlist.tracks).and_then(|total| total.total),
        id: playlist.id,
        name: playlist.name,
    }
}

pub fn to_track(wrapper: ApiItemWrapper) -> Option<SpotifyTrack> {
    let added_at = wrapper.added_at.filter(|date| !date.is_empty());
    let track = wrapper.item.or(wrapper.track)?;

    if track.is_local || track.kind.as_deref().is_some_and(|kind| kind != "track") {
        return None;
    }

    Some(SpotifyTrack {
        spotify_id: track.id?,
        title: track.name,
        artists: track
            .artists
            .into_iter()
            .map(|artist| artist.name)
            .filter(|name| !name.is_empty())
            .collect(),
        album: track.album.and_then(|album| album.name),
        duration_ms: track.duration_ms,
        isrc: track
            .external_ids
            .and_then(|ids| ids.isrc)
            .filter(|isrc| !isrc.is_empty()),
        added_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_new_and_old_item_shapes() {
        let page: Page<ApiItemWrapper> = serde_json::from_str(
            r#"{
                "items": [
                    {"added_at": "x", "item": {"id": "1", "type": "track", "name": "Song", "duration_ms": 1000,
                        "artists": [{"name": "A"}, {"name": "B"}], "album": {"name": "Al"},
                        "external_ids": {"isrc": "USAAA0000001"}}},
                    {"added_at": "x", "track": {"id": "2", "type": "track", "name": "Old", "duration_ms": 2000, "artists": []}},
                    {"added_at": "x", "item": {"id": "3", "type": "episode", "name": "Podcast"}},
                    {"added_at": "x", "item": {"id": null, "type": "track", "name": "Local", "is_local": true}},
                    {"added_at": "x", "item": null}
                ],
                "next": null,
                "total": 5
            }"#,
        )
        .unwrap();

        let tracks: Vec<_> = page.items.into_iter().filter_map(to_track).collect();

        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].artists, vec!["A", "B"]);
        assert_eq!(tracks[0].isrc.as_deref(), Some("USAAA0000001"));
        assert_eq!(tracks[1].title, "Old");
        assert_eq!(tracks[1].added_at.as_deref(), Some("x"));
    }

    #[test]
    fn playlists_are_importable_when_owned_or_collaborative() {
        let page: Page<ApiPlaylist> = serde_json::from_str(
            r#"{"items": [
                {"id": "a", "name": "Mine", "owner": {"id": "me"}, "collaborative": false, "items": {"total": 3}},
                {"id": "b", "name": "Theirs", "owner": {"id": "spotify", "display_name": "Spotify"}, "collaborative": false, "tracks": {"total": 50}},
                {"id": "c", "name": "Shared", "owner": {"id": "friend"}, "collaborative": true, "images": null}
            ]}"#,
        )
        .unwrap();

        let playlists: Vec<_> = page.items.into_iter().map(|p| to_playlist(p, "me")).collect();

        assert!(playlists[0].importable);
        assert_eq!(playlists[0].track_count, Some(3));
        assert!(!playlists[1].importable);
        assert_eq!(playlists[1].owner_name.as_deref(), Some("Spotify"));
        assert_eq!(playlists[1].track_count, Some(50));
        assert!(playlists[2].importable);
    }
}
