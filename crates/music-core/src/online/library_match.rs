//! Finding the library song a song from elsewhere (an online result, a
//! Spotify track) refers to. Mirrors apps/desktop/src/online/library-match.ts.
//!
//! 1. MusicBrainz recording id (songs downloaded from MusicBrainz results,
//!    or tagged by Picard).
//! 2. ISRC. Explicit and clean versions have different ISRCs.
//! 3. Fuzzy: same title (ignoring bracketed parts like "(feat. …)"), artist
//!    contained in the song's artist, length within 3 s. Only for songs
//!    without a recording id: those are identified exactly already, and a
//!    fuzzy match would say "in library" for the clean version when only the
//!    explicit one is.

use std::collections::HashMap;

use super::{core_title, text::normalize, OnlineTrack};
use crate::track::Track;

const LENGTH_TOLERANCE_SECS: f64 = 3.0;

/// What's known about a song from any source.
#[derive(Debug, Clone, Default)]
pub struct MatchInput {
    pub recording_id: Option<String>,
    pub isrc: Option<String>,
    pub title: String,
    /// The primary artist.
    pub artist: String,
    pub length_ms: Option<u64>,
}

/// The library, indexed for matching. Build once per library listing.
pub struct LibraryIndex<'a> {
    by_recording_id: HashMap<&'a str, &'a Track>,
    by_isrc: HashMap<String, &'a Track>,
    /// Only songs without a recording id.
    by_title: HashMap<String, Vec<&'a Track>>,
}

/// Drops bracketed parts, so "Get Lucky (feat. …)" and "Get Lucky [Radio
/// Edit]" share a key with "Get Lucky".
fn title_key(title: &str) -> String {
    let mut stripped = String::with_capacity(title.len());
    let mut depth = 0usize;

    for c in title.chars() {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' if depth > 0 => depth -= 1,
            _ if depth == 0 => stripped.push(c),
            _ => {}
        }
    }

    let key = normalize(&stripped);
    if key.is_empty() { normalize(title) } else { key }
}

impl<'a> LibraryIndex<'a> {
    pub fn new(tracks: &'a [Track]) -> Self {
        let mut index = Self { by_recording_id: HashMap::new(), by_isrc: HashMap::new(), by_title: HashMap::new() };

        for track in tracks {
            if let Some(id) = &track.musicbrainz_recording_id {
                index.by_recording_id.insert(id, track);
            }
            if let Some(isrc) = &track.isrc {
                index.by_isrc.insert(isrc.to_uppercase(), track);
            }
            if track.musicbrainz_recording_id.is_none() {
                index.by_title.entry(title_key(&track.title)).or_default().push(track);
            }
        }

        index
    }

    pub fn find(&self, input: &MatchInput) -> Option<&'a Track> {
        let exact = input
            .recording_id
            .as_deref()
            .and_then(|id| self.by_recording_id.get(id))
            .or_else(|| input.isrc.as_ref().and_then(|isrc| self.by_isrc.get(&isrc.to_uppercase())));

        if let Some(track) = exact {
            return Some(track);
        }

        let artist = normalize(&input.artist);
        if artist.is_empty() {
            return None;
        }

        let length = input.length_ms.map(|ms| ms as f64 / 1000.0);

        self.by_title.get(&title_key(&input.title))?.iter().copied().find(|track| {
            normalize(track.artist.as_deref().unwrap_or("")).contains(&artist)
                && match (length, track.duration) {
                    (Some(length), Some(duration)) if duration > 0.0 => (duration - length).abs() <= LENGTH_TOLERANCE_SECS,
                    _ => true,
                }
        })
    }

    /// The library song an online result is, if any.
    pub fn find_online(&self, online: &OnlineTrack) -> Option<&'a Track> {
        use super::track::OnlineSource;

        self.find(&MatchInput {
            // Deezer ids aren't MusicBrainz ids.
            recording_id: (online.source != OnlineSource::Deezer).then(|| online.recording_id.clone()),
            isrc: online.isrc.clone(),
            title: online.title.clone(),
            artist: online.artists.first().map(|a| a.name.clone()).unwrap_or_else(|| online.artist_credit.clone()),
            length_ms: online.length_ms,
        })
    }

    /// The library song a song from elsewhere is, trying its title as given
    /// and then without suffixes like "- Remastered 2011".
    pub fn find_loosely(&self, input: &MatchInput) -> Option<&'a Track> {
        self.find(input).or_else(|| {
            let core = core_title(&input.title);
            (core != input.title).then(|| self.find(&MatchInput { title: core, ..input.clone() })).flatten()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: &str, title: &str, artist: &str, duration: f64) -> Track {
        Track {
            album_key: None,
            artist_keys: vec![],
            id: id.into(),
            title: title.into(),
            artist: Some(artist.into()),
            album: None,
            genre: None,
            year: None,
            track_number: None,
            disc_number: None,
            duration: Some(duration),
            isrc: None,
            musicbrainz_recording_id: None,
            cover_art: None,
            album_art: None,
            source_id: "server".into(),
            uri: format!("{}.m4a", id),
        }
    }

    #[test]
    fn matches_like_the_desktop() {
        let mut tagged = track("tagged", "Creep", "Radiohead", 238.0);
        tagged.isrc = Some("gbaye9200070".into());
        let mut explicit = track("explicit", "Song", "Artist", 200.0);
        explicit.musicbrainz_recording_id = Some("mbid-1".into());
        let library = vec![
            tagged,
            explicit,
            track("fuzzy", "Get Lucky (feat. Pharrell Williams)", "Daft Punk, Pharrell Williams", 369.0),
        ];
        let index = LibraryIndex::new(&library);
        let input = |title: &str, artist: &str| MatchInput { title: title.into(), artist: artist.into(), length_ms: Some(368_000), ..Default::default() };

        let by_isrc = MatchInput { isrc: Some("GBAYE9200070".into()), title: "x".into(), ..Default::default() };
        assert_eq!(index.find(&by_isrc).unwrap().id, "tagged");

        let by_id = MatchInput { recording_id: Some("mbid-1".into()), title: "x".into(), ..Default::default() };
        assert_eq!(index.find(&by_id).unwrap().id, "explicit");

        assert_eq!(index.find(&input("Get Lucky [Radio Edit]", "Daft Punk")).unwrap().id, "fuzzy");
        assert!(index.find(&input("Get Lucky", "Someone Else")).is_none());
        assert!(index.find(&MatchInput { length_ms: Some(300_000), ..input("Get Lucky", "Daft Punk") }).is_none());

        // Songs with a recording id are only matched exactly.
        assert!(index.find(&input("Song", "Artist")).is_none());

        // Spotify-style suffixes.
        assert_eq!(index.find_loosely(&input("Get Lucky - Remastered 2013", "Daft Punk")).unwrap().id, "fuzzy");
    }
}
