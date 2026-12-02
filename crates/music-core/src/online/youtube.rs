//! Finds the YouTube video whose audio matches a MusicBrainz recording.
//!
//! YouTube Music's "songs" search is tried first: it mostly returns official
//! audio uploads, and their full info carries `artists`/`track` fields. Its
//! flat results only have titles, though, so the best few are fetched in
//! full (~2 s each) before scoring. Plain YouTube search is the fallback; its
//! flat results already include channel and duration.
//!
//! Rules learned from testing:
//! - Match the artist on YouTube's `artists` field or the channel, never on
//!   the video title: uploads like "Espresso (By Sabrina Carpenter)" from an
//!   unrelated channel are covers.
//! - Reject durations more than 10 s off; when MusicBrainz has no length,
//!   demand a full title match instead.
//! - Refuse to guess: below the threshold the job fails with "no match".

use serde::{Deserialize, Serialize};

use super::{
    musicbrainz::OnlineTrack,
    run_to_end,
    text::{normalize, unexpected_markers, word_coverage},
    tools::ToolPaths,
    Cancel, OnlineError,
};

const MATCH_THRESHOLD: f64 = 60.0;
const SEARCH_RESULTS: &str = "8";
const RESOLVE_COUNT: usize = 3;
/// Most candidates offered for manual choice when nothing matched.
const MAX_CHOICES: usize = 10;

/// Hosts accepted for a manually chosen source.
const YOUTUBE_HOSTS: &[&str] = &[
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
];

#[derive(Debug, Clone, Deserialize)]
struct Candidate {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    webpage_url: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    uploader: Option<String>,
    #[serde(default)]
    duration: Option<f64>,
    #[serde(default)]
    artists: Option<Vec<String>>,
    #[serde(default)]
    track: Option<String>,
}

impl Candidate {
    fn title(&self) -> &str {
        self.title.as_deref().unwrap_or("")
    }

    fn channel(&self) -> &str {
        self.channel.as_deref().or(self.uploader.as_deref()).unwrap_or("")
    }

    fn watch_url(&self) -> Option<String> {
        self.id
            .as_ref()
            .map(|id| format!("https://www.youtube.com/watch?v={}", id))
            .or_else(|| self.webpage_url.clone())
            .or_else(|| self.url.clone())
    }

    fn to_choice(&self, score: Option<f64>) -> Option<VideoCandidate> {
        Some(VideoCandidate {
            url: self.watch_url()?,
            title: self.title().to_string(),
            channel: self.channel().to_string(),
            duration: self.duration,
            thumbnail_url: self
                .id
                .as_ref()
                .map(|id| format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", id)),
            score,
        })
    }
}

#[derive(Debug, Clone)]
pub struct VideoMatch {
    pub url: String,
    pub title: String,
    pub channel: String,
    pub score: f64,
}

/// A video offered for manual choice when no match was confident.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoCandidate {
    pub url: String,
    pub title: String,
    pub channel: String,
    /// Seconds.
    pub duration: Option<f64>,
    pub thumbnail_url: Option<String>,
    /// Match score; `None` when the duration ruled it out.
    pub score: Option<f64>,
}

pub enum MatchOutcome {
    Found(VideoMatch),
    /// Nothing scored high enough. Best-first, possibly empty.
    NoConfidentMatch(Vec<VideoCandidate>),
}

/// Checks a user-supplied source URL and returns it normalized. Only YouTube
/// is accepted: other sites may not offer m4a audio, and this keeps arbitrary
/// strings from reaching yt-dlp.
pub fn validate_source_url(url: &str) -> Result<String, OnlineError> {
    let invalid = || OnlineError::Other("Paste a YouTube or YouTube Music link.".into());
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| invalid())?;

    let host_ok = parsed
        .host_str()
        .is_some_and(|host| YOUTUBE_HOSTS.contains(&host.to_ascii_lowercase().as_str()));

    if matches!(parsed.scheme(), "http" | "https") && host_ok {
        Ok(parsed.to_string())
    } else {
        Err(invalid())
    }
}

pub async fn find_match(
    tools: &ToolPaths,
    track: &OnlineTrack,
    cancel: &mut Cancel,
) -> Result<MatchOutcome, OnlineError> {
    let query = format!("{} - {}", track.artist_credit, track.title);
    let reference = reference_text(track);
    // Everything scored, kept for manual choice if nothing passes.
    let mut considered: Vec<Candidate> = Vec::new();

    // 1. YouTube Music songs search, shortlisted by title, resolved in full.
    let music_url = format!(
        "https://music.youtube.com/search?q={}#songs",
        urlencode(&query)
    );
    let flat = search_flat(tools, &music_url, cancel).await?;

    let shortlist: Vec<String> = flat
        .iter()
        .filter(|candidate| word_coverage(&track.title, candidate.title()) >= 0.5)
        .filter(|candidate| unexpected_markers(candidate.title(), &reference).is_empty())
        .filter_map(Candidate::watch_url)
        .take(RESOLVE_COUNT)
        .collect();

    if !shortlist.is_empty() {
        let resolved = resolve(tools, &shortlist, cancel).await?;

        if let Some(found) = best_match(&resolved, track) {
            return Ok(MatchOutcome::Found(found));
        }

        considered.extend(resolved);
    }

    // 2. Plain YouTube search.
    let fallback = search_flat(tools, &format!("ytsearch{}:{}", SEARCH_RESULTS, query), cancel).await?;

    if let Some(found) = best_match(&fallback, track) {
        return Ok(MatchOutcome::Found(found));
    }

    considered.extend(fallback);

    // YouTube Music results the title filter skipped are often the right song
    // under another title (アイドル for "Idol"). Resolve a few so the picker
    // can show their channel and duration. They're only offered, never
    // auto-picked: with no title match, artist + duration alone could pick a
    // different song by the same artist.
    let unchecked: Vec<String> = flat
        .iter()
        .filter_map(Candidate::watch_url)
        .filter(|url| !shortlist.contains(url))
        .take(RESOLVE_COUNT)
        .collect();

    if !unchecked.is_empty() {
        considered.extend(resolve(tools, &unchecked, cancel).await?);
    }

    Ok(MatchOutcome::NoConfidentMatch(choices(&considered, track)))
}

/// Scored, de-duplicated (resolved entries come first, so they win) and
/// sorted best-first, with duration-rejected videos last.
fn choices(considered: &[Candidate], track: &OnlineTrack) -> Vec<VideoCandidate> {
    let mut seen = std::collections::HashSet::new();
    let mut choices: Vec<VideoCandidate> = considered
        .iter()
        .filter(|candidate| candidate.watch_url().is_some_and(|url| seen.insert(url)))
        .filter_map(|candidate| candidate.to_choice(score(candidate, track)))
        .collect();

    choices.sort_by(|a, b| match (a.score, b.score) {
        (Some(a), Some(b)) => b.total_cmp(&a),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    choices.truncate(MAX_CHOICES);
    choices
}

fn reference_text(track: &OnlineTrack) -> String {
    format!("{} {}", track.title, track.disambiguation.as_deref().unwrap_or(""))
}

fn urlencode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
            _ => format!("%{:02X}", byte),
        })
        .collect()
}

async fn search_flat(tools: &ToolPaths, source: &str, cancel: &mut Cancel) -> Result<Vec<Candidate>, OnlineError> {
    let mut command = tools.ytdlp_command();
    command.args([
        "--dump-json",
        "--flat-playlist",
        "--no-warnings",
        "--ignore-errors",
        "--playlist-end",
        SEARCH_RESULTS,
        "--",
        source,
    ]);

    json_lines(run_to_end(command, cancel).await?)
}

async fn resolve(tools: &ToolPaths, urls: &[String], cancel: &mut Cancel) -> Result<Vec<Candidate>, OnlineError> {
    let mut command = tools.ytdlp_command();
    command
        .args(["--dump-json", "--skip-download", "--no-playlist", "--no-warnings", "--ignore-errors", "--"])
        .args(urls);

    json_lines(run_to_end(command, cancel).await?)
}

/// yt-dlp prints one JSON object per line. With `--ignore-errors` it exits
/// non-zero if any entry failed, so only fail when nothing came back.
fn json_lines(output: std::process::Output) -> Result<Vec<Candidate>, OnlineError> {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let candidates: Vec<Candidate> = stdout
        .lines()
        .filter(|line| line.starts_with('{'))
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();

    if candidates.is_empty() && !output.status.success() {
        return Err(OnlineError::Download(super::last_error_line(&output.stderr)));
    }

    Ok(candidates)
}

fn best_match(candidates: &[Candidate], track: &OnlineTrack) -> Option<VideoMatch> {
    candidates
        .iter()
        .filter_map(|candidate| score(candidate, track).map(|score| (score, candidate)))
        .filter(|(score, _)| *score >= MATCH_THRESHOLD)
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .and_then(|(score, candidate)| {
            Some(VideoMatch {
                url: candidate.watch_url()?,
                title: candidate.title().to_string(),
                channel: candidate.channel().to_string(),
                score,
            })
        })
}

/// `None` rules the candidate out entirely (wrong duration).
fn score(candidate: &Candidate, track: &OnlineTrack) -> Option<f64> {
    let title = candidate.title();
    let channel = candidate.channel();
    let mut score = 0.0;

    match (track.length_ms, candidate.duration) {
        (Some(length_ms), Some(duration)) => {
            let diff = (duration - length_ms as f64 / 1000.0).abs();

            if diff > 10.0 {
                return None;
            }

            score += if diff <= 3.0 { 30.0 } else { 10.0 };
        }
        _ => {}
    }

    if !unexpected_markers(title, &reference_text(track)).is_empty() {
        score -= 40.0;
    }

    let artist_names: Vec<String> = track
        .artists
        .iter()
        .map(|artist| normalize(&artist.name))
        .filter(|name| !name.is_empty())
        .collect();

    let artist_matched = match &candidate.artists {
        Some(artists) if !artists.is_empty() => artists
            .iter()
            .any(|artist| artist_names.contains(&normalize(artist))),
        _ => {
            let channel = normalize(channel.trim_end_matches(" - Topic"));
            !channel.is_empty() && artist_names.iter().any(|name| channel.contains(name.as_str()))
        }
    };

    let padded_title = format!(" {} ", normalize(title));

    if artist_matched {
        score += 30.0;

        if channel.ends_with(" - Topic") {
            score += 10.0;
        }
    } else if [" by ", " in the style of ", " originally performed "]
        .iter()
        .any(|pattern| padded_title.contains(pattern))
    {
        score -= 40.0;
    }

    let title_hit = match &candidate.track {
        Some(track_name) if normalize(track_name) == normalize(&track.title) => 1.0,
        _ => word_coverage(&track.title, title),
    };

    score += 20.0 * title_hit;

    if track.length_ms.is_none() && title_hit < 1.0 {
        score -= 20.0;
    }

    Some(score)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::online::musicbrainz::OnlineArtist;

    fn track(title: &str, artist: &str, length_ms: Option<u64>) -> OnlineTrack {
        OnlineTrack {
            source: crate::online::track::OnlineSource::Musicbrainz,
            recording_id: "rec".into(),
            title: title.into(),
            artist_credit: artist.into(),
            artists: vec![OnlineArtist { id: "a".into(), name: artist.into() }],
            disambiguation: None,
            length_ms,
            isrc: None,
            release: None,
            cover_url: None,
            preview_url: None,
        }
    }

    fn candidate(title: &str, channel: &str, duration: f64, artists: Option<&[&str]>) -> Candidate {
        Candidate {
            id: Some(title.replace(' ', "")),
            url: None,
            webpage_url: None,
            title: Some(title.into()),
            channel: Some(channel.into()),
            uploader: None,
            duration: Some(duration),
            artists: artists.map(|a| a.iter().map(|s| s.to_string()).collect()),
            track: None,
        }
    }

    #[test]
    fn picks_the_official_upload_over_a_cover_titled_with_the_artist() {
        let espresso = track("Espresso", "Sabrina Carpenter", Some(175_000));
        let cover = candidate("Espresso (By Sabrina Carpenter)", "Release - Topic", 174.0, None);
        let official = candidate("Espresso", "Sabrina Carpenter", 175.0, Some(&["Sabrina Carpenter"]));

        let found = best_match(&[cover, official], &espresso).unwrap();

        assert_eq!(found.channel, "Sabrina Carpenter");
    }

    #[test]
    fn rejects_wrong_durations_and_live_versions() {
        let creep = track("Creep", "Radiohead", Some(237_000));

        assert!(score(&candidate("Creep", "Radiohead", 260.0, Some(&["Radiohead"])), &creep).is_none());
        assert!(best_match(&[candidate("Creep (Live)", "Radiohead", 238.0, Some(&["Radiohead"]))], &creep).is_none());
    }

    #[test]
    fn refuses_to_guess_without_an_artist_match() {
        let idol = track("Idol", "YOASOBI", Some(212_000));
        let fan_upload = candidate("Idol lyrics", "mimanimi", 216.0, None);

        assert!(best_match(&[fan_upload], &idol).is_none());
    }

    #[test]
    fn choices_are_deduplicated_and_sorted_best_first() {
        let idol = track("Idol", "YOASOBI", Some(212_000));
        let fan = candidate("Idol lyrics", "mimanimi", 214.0, None);
        let mut far = candidate("Idol", "YOASOBI", 260.0, Some(&["YOASOBI"]));
        let close = candidate("Idol", "YOASOBI", 215.0, Some(&["YOASOBI"]));
        far.id = Some("far".into());

        let picked = choices(&[far.clone(), fan.clone(), close, fan], &idol);

        assert_eq!(picked.len(), 3, "duplicates removed");
        assert!(picked[0].score > picked[1].score);
        assert_eq!(picked[2].score, None, "duration-rejected video last");
        assert_eq!(picked[2].duration, Some(260.0));
    }

    #[test]
    fn only_youtube_source_urls_are_accepted() {
        assert!(validate_source_url("https://www.youtube.com/watch?v=abc").is_ok());
        assert!(validate_source_url(" https://music.youtube.com/watch?v=abc ").is_ok());
        assert!(validate_source_url("https://youtu.be/abc").is_ok());
        assert!(validate_source_url("https://evil.example/watch?v=abc").is_err());
        assert!(validate_source_url("https://youtube.com.evil.example/").is_err());
        assert!(validate_source_url("file:///etc/passwd").is_err());
        assert!(validate_source_url("--exec rm").is_err());
    }

    #[test]
    fn handles_missing_musicbrainz_length() {
        let song = track("Hoppípolla", "Sigur Rós", None);
        let official = candidate("Hoppipolla", "Sigur Rós - Topic", 269.0, None);

        assert!(best_match(&[official], &song).is_some());
    }
}
