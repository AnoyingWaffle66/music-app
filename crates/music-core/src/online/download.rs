//! Download jobs: match on YouTube → download m4a → tag → move into the
//! music folder. Each job reports its state through `download:update` events.
//!
//! Work happens in `<app cache>/downloads/<job id>/`, which is removed when
//! the job ends (and wholesale at startup, in case the app was killed), so
//! the music folder only ever sees finished, tagged files.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as StdMutex},
};

use lofty::{
    config::WriteOptions,
    file::TaggedFileExt,
    picture::{MimeType, Picture, PictureType},
    prelude::*,
    probe::Probe,
    tag::{ItemKey, Tag},
};
use serde::Serialize;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    sync::{watch, Mutex, Semaphore},
};

use super::{
    last_error_line,
    deezer::Deezer,
    musicbrainz::{cover_url, MusicBrainz},
    track::{OnlineSource, OnlineTrack, RecordingDetails},
    text::normalize,
    tools::{ToolPaths, Tools},
    youtube::{self, MatchOutcome, VideoCandidate},
    Cancel, OnlineError,
};
use crate::{
    library::create_track,
    lyrics::{Lookup, Lyrics, LyricsQuery},
    track::Track,
};

const MAX_CONCURRENT_DOWNLOADS: usize = 2;
/// Cover Art Archive sizes to try, largest first; `None` is the original.
const COVER_SIZES: &[Option<u32>] = &[Some(1200), Some(500), None];
const MAX_COVER_BYTES: usize = 15 * 1024 * 1024;
/// Longest file/folder name component, in bytes. Filesystems allow 255;
/// staying well under leaves room for " (2)" and the extension.
const MAX_NAME_BYTES: usize = 150;
/// MusicBrainz disambiguations that name a version, and so belong in a file
/// name. Others are free-form notes ("You're so fucking special", "live,
/// 1992-06-22: BBC session") and stay out; collisions get " (2)" instead.
const VERSION_QUALIFIERS: &[&str] = &[
    "explicit", "clean", "radio edit", "edit", "single version", "album version",
    "extended version", "extended mix", "original mix", "remastered", "remaster",
    "mono", "stereo", "acoustic", "instrumental",
];

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum DownloadState {
    Queued,
    /// Installing or updating yt-dlp (first download, or once a day).
    Preparing,
    Matching,
    /// `progress` is 0–1 when the size is known.
    Downloading { progress: Option<f64> },
    Tagging,
    Done { track: Track },
    /// No YouTube video matched confidently. The user can pick one of these
    /// (or paste a link) and start again with that source.
    NeedsChoice { candidates: Vec<VideoCandidate> },
    Failed { error: OnlineError },
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadUpdate {
    pub job_id: String,
    pub recording_id: String,
    #[serde(flatten)]
    pub state: DownloadState,
}

struct Job {
    recording_id: String,
    cancel: watch::Sender<bool>,
}

pub struct DownloadManager {
    jobs: StdMutex<HashMap<String, Job>>,
    slots: Arc<Semaphore>,
    /// How many downloads may run at once (the permits `slots` was given).
    limit: std::sync::atomic::AtomicUsize,
    /// Serializes choosing a free file name and moving the file there, so two
    /// jobs can't both claim "01 - Title.m4a".
    placement: Mutex<()>,
    temp_root: PathBuf,
}

/// What a running job needs from the app.
pub struct PipelineContext<'a> {
    pub tools: &'a Tools,
    pub deezer: &'a Deezer,
    pub musicbrainz: &'a MusicBrainz,
    /// Fetches the song's lyrics too when set.
    pub lyrics: Option<&'a Lyrics>,
    pub placement: &'a Mutex<()>,
    pub job_dir: PathBuf,
    pub music_folder: PathBuf,
    /// Where in `music_folder` the song goes (see [`render_destination`]);
    /// None for `{albumArtist}/{album}/{track:02} - {title}`.
    pub naming_template: Option<String>,
}

impl DownloadManager {
    pub fn new(temp_root: PathBuf) -> Self {
        // Leftovers from a crash or a kill mid-download.
        let _ = std::fs::remove_dir_all(&temp_root);

        Self {
            jobs: StdMutex::new(HashMap::new()),
            slots: Arc::new(Semaphore::new(MAX_CONCURRENT_DOWNLOADS)),
            limit: std::sync::atomic::AtomicUsize::new(MAX_CONCURRENT_DOWNLOADS),
            placement: Mutex::new(()),
            temp_root,
        }
    }

    /// Registers a job and returns its id plus a cancel handle, or the id of
    /// the job already downloading this recording.
    pub fn register(&self, recording_id: &str) -> Result<(String, Cancel), String> {
        let mut jobs = self.jobs.lock().unwrap();

        if let Some((id, _)) = jobs.iter().find(|(_, job)| job.recording_id == recording_id) {
            return Err(id.clone());
        }

        let job_id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = watch::channel(false);

        jobs.insert(
            job_id.clone(),
            Job {
                recording_id: recording_id.to_string(),
                cancel: sender,
            },
        );

        Ok((job_id, Cancel::new(receiver)))
    }

    pub fn finish(&self, job_id: &str) {
        self.jobs.lock().unwrap().remove(job_id);
    }

    /// Returns false if no such job is running.
    pub fn cancel(&self, job_id: &str) -> bool {
        match self.jobs.lock().unwrap().get(job_id) {
            Some(job) => {
                let _ = job.cancel.send(true);
                true
            }
            None => false,
        }
    }

    /// Lets `limit` downloads run at once. Lowering it waits for running
    /// downloads to finish rather than stopping them. Call within a Tokio
    /// runtime.
    pub fn set_max_concurrent(&self, limit: usize) {
        use std::sync::atomic::Ordering;

        let limit = limit.max(1);
        let previous = self.limit.swap(limit, Ordering::SeqCst);

        if limit > previous {
            self.slots.add_permits(limit - previous);
        } else if limit < previous {
            let slots = self.slots.clone();
            let surplus = (previous - limit) as u32;

            tokio::spawn(async move {
                if let Ok(permits) = slots.acquire_many_owned(surplus).await {
                    permits.forget();
                }
            });
        }
    }

    pub fn slots(&self) -> Arc<Semaphore> {
        self.slots.clone()
    }

    pub fn placement(&self) -> &Mutex<()> {
        &self.placement
    }

    pub fn job_dir(&self, job_id: &str) -> PathBuf {
        self.temp_root.join(job_id)
    }
}

pub enum PipelineResult {
    Done(Track),
    NeedsChoice(Vec<VideoCandidate>),
}

/// Removes the job's work directory however the job ends.
struct JobDirGuard(PathBuf);

impl Drop for JobDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// `source_url` skips matching and downloads that video (already validated
/// by `youtube::validate_source_url`).
pub async fn run_pipeline(
    context: PipelineContext<'_>,
    track: &OnlineTrack,
    source_url: Option<&str>,
    cancel: &mut Cancel,
    emit: &(dyn Fn(DownloadState) + Send + Sync),
) -> Result<PipelineResult, OnlineError> {
    if let Some(problem) = crate::library::folder_problem(&context.music_folder) {
        return Err(OnlineError::Other(problem));
    }

    emit(DownloadState::Preparing);
    let tools = context.tools.ensure().await?;
    cancel.check()?;

    let video_url = match source_url {
        Some(url) => {
            println!("Using chosen source for \"{}\" by {}: {}", track.title, track.artist_credit, url);
            url.to_string()
        }
        None => {
            emit(DownloadState::Matching);

            match youtube::find_match(&tools, track, cancel).await? {
                MatchOutcome::Found(video) => {
                    // Kept in the log so a wrong match can be traced to its source video.
                    println!(
                        "Matched \"{}\" by {} → \"{}\" ({}) score {:.0}: {}",
                        track.title, track.artist_credit, video.title, video.channel, video.score, video.url
                    );
                    video.url
                }
                MatchOutcome::NoConfidentMatch(candidates) => {
                    println!(
                        "No confident match for \"{}\" by {}; offering {} candidates",
                        track.title,
                        track.artist_credit,
                        candidates.len()
                    );
                    return Ok(PipelineResult::NeedsChoice(candidates));
                }
            }
        }
    };

    tokio::fs::create_dir_all(&context.job_dir)
        .await
        .map_err(|error| OnlineError::Other(format!("Couldn't create download folder: {}", error)))?;
    let _cleanup = JobDirGuard(context.job_dir.clone());

    emit(DownloadState::Downloading { progress: None });

    // Metadata and artwork don't depend on the audio, so fetch them while it
    // downloads. Neither is essential: failures just leave fields empty.
    let http = context.musicbrainz.http().clone();
    let metadata = async {
        let (track, details, cover) = match track.source {
            OnlineSource::Deezer => {
                let completed = context.deezer.complete(track).await;
                let cover = fetch_cover(&http, &completed.cover_urls).await;
                (completed.track, completed.details, cover)
            }
            OnlineSource::Musicbrainz => {
                let cover_urls = musicbrainz_cover_urls(track);
                let (details, cover) = tokio::join!(
                    context.musicbrainz.recording_details(&track.recording_id),
                    fetch_cover(&http, &cover_urls),
                );
                let details = details.unwrap_or_else(|error| {
                    eprintln!("MusicBrainz details unavailable: {}", error);
                    RecordingDetails::default()
                });
                (track.clone(), details, cover)
            }
        };

        // Looked up with the completed metadata, which is what the tags get.
        let lyrics = match context.lyrics {
            Some(lyrics) => match lyrics.lookup(&lyrics_query(&track)).await {
                Ok(lookup) => Some(lookup),
                Err(error) => {
                    eprintln!("Lyrics unavailable for \"{}\": {}", track.title, error);
                    None
                }
            },
            None => None,
        };

        (track, details, cover, lyrics)
    };
    let (audio, (track, details, cover, lyrics)) = tokio::join!(
        download_audio(&tools, &video_url, &context.job_dir, cancel, emit),
        metadata,
    );
    let audio = audio?;
    let track = &track;

    cancel.check()?;
    emit(DownloadState::Tagging);

    let tag_track = track.clone();
    let tag_path = audio.clone();
    tokio::task::spawn_blocking(move || write_tags(&tag_path, &tag_track, &details, cover))
        .await
        .map_err(|error| OnlineError::Other(error.to_string()))??;

    cancel.check()?;

    let destination = {
        let _placing = context.placement.lock().await;
        let destination = free_destination(&context.music_folder, track, context.naming_template.as_deref());
        move_file(&audio, &destination).await?;
        destination
    };

    let audio_path = destination.clone();
    let track = tokio::task::spawn_blocking(move || create_track(&destination))
        .await
        .map_err(|error| OnlineError::Other(error.to_string()))?
        .ok_or_else(|| OnlineError::Other("Downloaded file couldn't be read back".into()))?;

    // A small file and maybe a small JSON write: fine on this thread.
    if let (Some(service), Some(lookup)) = (context.lyrics, lyrics) {
        save_lyrics(service, &audio_path, &track.id, lookup);
    }

    Ok(PipelineResult::Done(track))
}

fn lyrics_query(track: &OnlineTrack) -> LyricsQuery {
    LyricsQuery {
        title: track.title.clone(),
        artist: Some(track.artist_credit.clone()),
        album: track.release.as_ref().map(|release| release.title.clone()),
        duration: track.length_ms.map(|ms| ms as f64 / 1000.0),
    }
}

/// Lyrics never fail a download: problems are only logged.
fn save_lyrics(service: &Lyrics, audio: &Path, track_id: &str, lookup: Lookup) {
    if let Err(error) = service.save(audio, track_id, lookup) {
        eprintln!("Couldn't save lyrics for {}: {}", audio.display(), error);
    }
}

/// Downloads the best m4a/AAC stream (YouTube format 140/139). There's no
/// fallback to Opus/WebM because the player can't decode Opus.
pub(super) async fn download_audio(
    tools: &ToolPaths,
    url: &str,
    job_dir: &Path,
    cancel: &mut Cancel,
    emit: &(dyn Fn(DownloadState) + Send + Sync),
) -> Result<PathBuf, OnlineError> {
    let template = job_dir.join("audio.%(ext)s");
    let mut command = tools.ytdlp_command();
    command
        .args([
            "-f",
            "bestaudio[ext=m4a]",
            "--no-playlist",
            "--no-warnings",
            "--quiet",
            "--progress",
            "--newline",
            "--no-mtime",
            "--progress-template",
            "download:PROGRESS %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s",
            "-o",
        ])
        .arg(&template)
        .args(["--", url])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command
        .spawn()
        .map_err(|error| OnlineError::Tools(format!("Couldn't start yt-dlp: {}", error)))?;

    let stdout = child.stdout.take().expect("stdout is piped");
    let mut stderr = child.stderr.take().expect("stderr is piped");

    let progress = async {
        let mut lines = BufReader::new(stdout).lines();
        let mut last_reported = -1.0;

        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(fraction) = parse_progress(&line) {
                // ~1% steps keep the event stream small.
                // yt-dlp repeats its final line, so only report increases.
                let finished = fraction >= 1.0 && last_reported < 1.0;
                if fraction - last_reported >= 0.01 || finished {
                    last_reported = fraction;
                    emit(DownloadState::Downloading { progress: Some(fraction) });
                }
            }
        }
    };

    let mut stderr_bytes = Vec::new();
    let finished = async {
        let (_, _, status) = tokio::join!(
            progress,
            tokio::io::AsyncReadExt::read_to_end(&mut stderr, &mut stderr_bytes),
            child.wait(),
        );
        status
    };

    let status = tokio::select! {
        status = finished => status.map_err(|error| OnlineError::Download(error.to_string()))?,
        // Dropping `child` kills yt-dlp (kill_on_drop).
        _ = cancel.cancelled() => return Err(OnlineError::Cancelled),
    };

    if !status.success() {
        return Err(OnlineError::Download(last_error_line(&stderr_bytes)));
    }

    let audio = job_dir.join("audio.m4a");

    if audio.is_file() {
        Ok(audio)
    } else {
        Err(OnlineError::Download("yt-dlp finished without producing an m4a file".into()))
    }
}

/// Parses "PROGRESS <downloaded> <total> <estimate>" ("NA" when unknown).
fn parse_progress(line: &str) -> Option<f64> {
    let mut parts = line.strip_prefix("PROGRESS ")?.split_whitespace();
    let downloaded: f64 = parts.next()?.parse().ok()?;
    let total = parts.next().and_then(|v| v.parse::<f64>().ok());
    let estimate = parts.next().and_then(|v| v.parse::<f64>().ok());
    let total = total.or(estimate).filter(|total| *total > 0.0)?;

    Some((downloaded / total).clamp(0.0, 1.0))
}

struct Cover {
    data: Vec<u8>,
    mime: MimeType,
}

/// Cover Art Archive URLs for the track's release group, largest first.
fn musicbrainz_cover_urls(track: &OnlineTrack) -> Vec<String> {
    track
        .release
        .as_ref()
        .and_then(|release| release.release_group_id.as_ref())
        .map(|group| COVER_SIZES.iter().map(|size| cover_url(group, *size)).collect())
        .unwrap_or_default()
}

/// The first of `urls` that answers with a usable image.
async fn fetch_cover(http: &reqwest::Client, urls: &[String]) -> Option<Cover> {
    for url in urls {
        let Ok(response) = http.get(url).send().await else {
            continue;
        };

        if response.status() == reqwest::StatusCode::NOT_FOUND && is_cover_art_archive(url) {
            return None;
        }

        if !response.status().is_success() {
            continue;
        }

        let mime = match response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
        {
            Some(value) if value.starts_with("image/jpeg") => MimeType::Jpeg,
            Some(value) if value.starts_with("image/png") => MimeType::Png,
            _ => continue,
        };

        match response.bytes().await {
            Ok(bytes) if !bytes.is_empty() && bytes.len() <= MAX_COVER_BYTES => {
                return Some(Cover { data: bytes.to_vec(), mime });
            }
            _ => continue,
        }
    }

    None
}

/// A 404 from the Cover Art Archive means no art at any size.
fn is_cover_art_archive(url: &str) -> bool {
    url.starts_with("https://coverartarchive.org/")
}

/// Writes standard tag names (the ones MusicBrainz Picard uses), so other
/// players and taggers recognize the file.
fn write_tags(path: &Path, track: &OnlineTrack, details: &RecordingDetails, cover: Option<Cover>) -> Result<(), OnlineError> {
    let tag_error = |error: lofty::error::LoftyError| OnlineError::Other(format!("Couldn't tag file: {}", error));

    let mut file = Probe::open(path).and_then(|probe| probe.read()).map_err(tag_error)?;
    let tag_type = file.primary_tag_type();

    // Start clean: only our metadata ends up in the file.
    file.remove(tag_type);
    let mut tag = Tag::new(tag_type);

    tag.set_title(track.title.clone());
    tag.set_artist(track.artist_credit.clone());
    // Deezer ids aren't MusicBrainz ids, so they stay out of these tags.
    let musicbrainz = track.source == OnlineSource::Musicbrainz;

    if musicbrainz {
        tag.insert_text(ItemKey::MusicBrainzRecordingId, track.recording_id.clone());

        if let Some(artist) = track.artists.first() {
            tag.insert_text(ItemKey::MusicBrainzArtistId, artist.id.clone());
        }
    }

    if let Some(isrc) = &track.isrc {
        tag.insert_text(ItemKey::Isrc, isrc.clone());
    }

    if let Some(release) = &track.release {
        tag.set_album(release.title.clone());
        tag.insert_text(
            ItemKey::AlbumArtist,
            release.album_artist.clone().unwrap_or_else(|| track.artist_credit.clone()),
        );
        if musicbrainz {
            tag.insert_text(ItemKey::MusicBrainzReleaseId, release.id.clone());

            if let Some(group) = &release.release_group_id {
                tag.insert_text(ItemKey::MusicBrainzReleaseGroupId, group.clone());
            }
        }
        if let Some(number) = release.track_number {
            tag.set_track(number);
        }
        if let Some(count) = release.track_count {
            tag.set_track_total(count);
        }
        if let Some(disc) = release.disc_number {
            tag.set_disk(disc);
        }
    }

    // The chosen release can be a reissue; the recording's first release
    // date is the song's original year.
    let date = details
        .first_release_date
        .clone()
        .or_else(|| track.release.as_ref().and_then(|release| release.date.clone()));

    if let Some(date) = date {
        tag.insert_text(ItemKey::RecordingDate, date);
    }

    if let Some(genre) = &details.genre {
        tag.set_genre(genre.clone());
    }

    if let Some(cover) = cover {
        tag.push_picture(Picture::new_unchecked(PictureType::CoverFront, Some(cover.mime), None, cover.data));
    }

    file.insert_tag(tag);
    file.save_to_path(path, WriteOptions::default()).map_err(tag_error)
}

/// `<music folder>/<album artist>/<album>/<NN> - <title>.m4a`, with a " (2)"
/// style suffix if that name is taken.
pub const DEFAULT_NAMING_TEMPLATE: &str = "{albumArtist}/{album}/{track:02} - {title}";

/// The value of one `{placeholder}`; empty when the song doesn't have it.
fn template_value(track: &OnlineTrack, name: &str, width: Option<usize>) -> String {
    let release = track.release.as_ref();
    let number = |n: Option<u32>| match (n, width) {
        (Some(n), Some(width)) => format!("{:0width$}", n, width = width),
        (Some(n), None) => n.to_string(),
        (None, _) => String::new(),
    };

    match name {
        "albumArtist" => release
            .and_then(|r| r.album_artist.clone())
            .unwrap_or_else(|| track.artist_credit.clone()),
        "artist" => track.artist_credit.clone(),
        "album" => release.map(|r| r.title.clone()).unwrap_or_default(),
        "title" => track.title.clone(),
        "track" => number(release.and_then(|r| r.track_number)),
        "disc" => number(release.and_then(|r| r.disc_number)),
        "year" => release
            .and_then(|r| r.date.as_deref())
            .and_then(|date| date.get(..4))
            .unwrap_or_default()
            .to_string(),
        _ => String::new(),
    }
}

/// Where `track` goes, relative to the library and without the extension,
/// from a naming template like `{albumArtist}/{album}/{track:02} - {title}`.
/// Values are made safe as file names. A missing value takes the text
/// around it along (`{track:02} - {title}` without a number is the title
/// alone), and a folder level that ends up empty is skipped.
pub fn render_destination(template: &str, track: &OnlineTrack) -> PathBuf {
    let mut path = PathBuf::new();
    let segments: Vec<&str> = template.split(['/', '\\']).filter(|s| !s.trim().is_empty()).collect();

    for (index, segment) in segments.iter().enumerate() {
        let mut rendered = String::new();
        let mut rest = *segment;

        while let Some(start) = rest.find('{') {
            rendered.push_str(&rest[..start]);
            let Some(end) = rest[start..].find('}').map(|end| start + end) else {
                rendered.push_str(&rest[start..]);
                rest = "";
                break;
            };

            let placeholder = &rest[start + 1..end];
            let (name, width) = match placeholder.split_once(':') {
                Some((name, width)) => (name, width.parse::<usize>().ok()),
                None => (placeholder, None),
            };

            // Slashes in a value must not create folders.
            rendered.push_str(&template_value(track, name, width).replace(['/', '\\'], "_"));
            rest = &rest[end + 1..];
        }
        rendered.push_str(rest);

        // Separators left dangling by an empty value.
        let trimmed = rendered.trim_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '_' | '.' | ','));
        let is_file = index == segments.len() - 1;

        if trimmed.is_empty() {
            if is_file {
                path.push(sanitize_component(&track.title));
            }
            continue;
        }

        path.push(sanitize_component(trimmed));
    }

    if path.as_os_str().is_empty() {
        path.push(sanitize_component(&track.title));
    }

    path
}

fn free_destination(music_folder: &Path, track: &OnlineTrack, template: Option<&str>) -> PathBuf {
    let relative = render_destination(template.unwrap_or(DEFAULT_NAMING_TEMPLATE), track);
    let folder = music_folder.join(relative.parent().unwrap_or(Path::new("")));
    let mut stem = relative
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| sanitize_component(&track.title));

    // Keeps explicit/clean versions of one song apart by name. Deezer flags
    // most tracks explicit without a clean twin, so only MusicBrainz's
    // disambiguations count.
    let disambiguation = track.disambiguation.as_ref().filter(|_| track.source == OnlineSource::Musicbrainz);
    if let Some(disambiguation) = disambiguation {
        if VERSION_QUALIFIERS.contains(&normalize(disambiguation).as_str()) {
            stem = sanitize_component(&format!("{} ({})", stem, disambiguation));
        }
    }

    let mut candidate = folder.join(format!("{}.m4a", stem));
    let mut n = 2;

    while candidate.exists() {
        candidate = folder.join(format!("{} ({}).m4a", stem, n));
        n += 1;
    }

    candidate
}

/// Makes `name` safe as a single path component on Windows, macOS and Linux.
pub(crate) fn sanitize_component(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();

    // Truncate on a char boundary.
    let mut truncated = String::new();
    for c in replaced.chars() {
        if truncated.len() + c.len_utf8() > MAX_NAME_BYTES {
            break;
        }
        truncated.push(c);
    }

    // Windows strips trailing dots/spaces; leading dots hide files on Unix.
    let trimmed = truncated.trim().trim_end_matches('.').trim_start_matches('.').trim();

    if trimmed.is_empty() {
        return "Unknown".to_string();
    }

    let stem = trimmed.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());

    if reserved {
        format!("{}_", trimmed)
    } else {
        trimmed.to_string()
    }
}

/// Renames, or copies then deletes when the cache and music folder are on
/// different filesystems. The copy goes to a hidden temp name first so the
/// library never sees a half-written file.
async fn move_file(from: &Path, to: &Path) -> Result<(), OnlineError> {
    let move_error = |error: std::io::Error| OnlineError::Other(format!("Couldn't move file into music folder: {}", error));

    if let Some(parent) = to.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(move_error)?;
    }

    if tokio::fs::rename(from, to).await.is_ok() {
        return Ok(());
    }

    let name = to.file_name().and_then(|name| name.to_str()).unwrap_or("download");

    // Android only lets audio types into Music/, so the temp name keeps the
    // extension there ("x.m4a" → ".x.part.m4a").
    #[cfg(target_os = "android")]
    let partial = to.with_file_name(match name.rsplit_once('.') {
        Some((stem, extension)) => format!(".{}.part.{}", stem, extension),
        None => format!(".{}.part", name),
    });
    #[cfg(not(target_os = "android"))]
    let partial = to.with_file_name(format!(".{}.part", name));

    let copied = async {
        tokio::fs::copy(from, &partial).await?;
        tokio::fs::rename(&partial, to).await
    }
    .await;

    if let Err(error) = copied {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(move_error(error));
    }

    let _ = tokio::fs::remove_file(from).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::online::track::OnlineRelease;

    fn templated(track_number: Option<u32>, album: Option<&str>) -> OnlineTrack {
        let mut track: OnlineTrack = serde_json::from_value(serde_json::json!({
            "recordingId": "x", "source": "deezer", "title": "Song: Live?", "artistCredit": "A/B",
            "artists": [], "lengthMs": null, "disambiguation": null, "isrcs": [], "release": null,
            "previewUrl": null, "explicit": false
        })).unwrap_or_else(|_| panic!("OnlineTrack shape changed; update this test"));
        track.release = album.map(|title| OnlineRelease {
            id: "r".into(),
            title: title.into(),
            release_group_id: None,
            date: Some("2001-05-03".into()),
            track_number,
            track_count: None,
            disc_number: Some(2),
            album_artist: None,
            primary_type: None,
        });
        track
    }

    #[test]
    fn naming_templates_render_safe_paths() {
        let full = templated(Some(7), Some("Best Of"));
        assert_eq!(render_destination(DEFAULT_NAMING_TEMPLATE, &full), PathBuf::from("A_B").join("Best Of").join("07 - Song_ Live_"));
        assert_eq!(render_destination("{year}/{disc}-{track:03} {title}", &full), PathBuf::from("2001").join("2-007 Song_ Live_"));

        // Missing values drop out with the text around them.
        let bare = templated(None, None);
        assert_eq!(render_destination(DEFAULT_NAMING_TEMPLATE, &bare), PathBuf::from("A_B").join("Song_ Live_"));
        assert_eq!(render_destination("{album}/{track}", &bare), PathBuf::from("Song_ Live_"));
    }

    #[test]
    fn parses_progress_lines() {
        assert_eq!(parse_progress("PROGRESS 50 100 NA"), Some(0.5));
        assert_eq!(parse_progress("PROGRESS 50 NA 200"), Some(0.25));
        assert_eq!(parse_progress("PROGRESS 50 NA NA"), None);
        assert_eq!(parse_progress("[download] 50%"), None);
    }

    #[test]
    fn file_names_include_only_version_qualifiers() {
        use crate::online::musicbrainz::{OnlineArtist, OnlineRelease};

        let root = std::env::temp_dir().join(format!("naming-{}", uuid::Uuid::new_v4()));
        let track = |disambiguation: Option<&str>| OnlineTrack {
            source: crate::online::track::OnlineSource::Musicbrainz,
            recording_id: "rec".into(),
            title: "Espresso".into(),
            artist_credit: "Sabrina Carpenter".into(),
            artists: vec![OnlineArtist { id: "a".into(), name: "Sabrina Carpenter".into() }],
            disambiguation: disambiguation.map(String::from),
            length_ms: None,
            isrc: None,
            release: Some(OnlineRelease {
                id: "r".into(),
                title: "Short n’ Sweet".into(),
                release_group_id: None,
                date: None,
                track_number: Some(7),
                track_count: None,
                disc_number: None,
                album_artist: None,
                primary_type: None,
            }),
            cover_url: None,
            preview_url: None,
        };

        let name = |d| free_destination(&root, &track(d), None).strip_prefix(&root).unwrap().to_path_buf();

        assert_eq!(name(Some("clean")), PathBuf::from("Sabrina Carpenter/Short n’ Sweet/07 - Espresso (clean).m4a"));
        assert_eq!(name(Some("You’re so special")), PathBuf::from("Sabrina Carpenter/Short n’ Sweet/07 - Espresso.m4a"));
        assert_eq!(name(None), PathBuf::from("Sabrina Carpenter/Short n’ Sweet/07 - Espresso.m4a"));
    }

    #[test]
    fn sanitizes_path_components() {
        assert_eq!(sanitize_component("AC/DC"), "AC_DC");
        assert_eq!(sanitize_component("What?: \"Yes\"*"), "What__ _Yes__");
        assert_eq!(sanitize_component("...hidden."), "hidden");
        assert_eq!(sanitize_component("  "), "Unknown");
        assert_eq!(sanitize_component("CON"), "CON_");
        assert_eq!(sanitize_component("com1.txt"), "com1.txt_");
        assert_eq!(sanitize_component("Common"), "Common");

        let long = "アイドル".repeat(30);
        let cut = sanitize_component(&long);
        assert!(cut.len() <= MAX_NAME_BYTES);
        assert!(long.starts_with(&cut));
    }

    // ------------------------------------------------------------
    // Network tests: MusicBrainz, GitHub (yt-dlp install) and YouTube.
    //   ONLINE_TEST_DIR=/some/empty/dir cargo test -- --ignored --nocapture
    // ------------------------------------------------------------

    fn test_root(name: &str) -> PathBuf {
        let root = PathBuf::from(std::env::var("ONLINE_TEST_DIR").expect("set ONLINE_TEST_DIR"));
        let dir = root.join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("music")).unwrap();
        dir
    }

    #[test]
    #[ignore = "network"]
    fn end_to_end_download() {
        let root = test_root("e2e");
        // Shared across tests so yt-dlp is only installed once.
        let bin = root.parent().unwrap().join("bin");

        crate::online::block_on(async {
            let musicbrainz = MusicBrainz::new().unwrap();
            let deezer = Deezer::new().unwrap();
            let tools = Tools::new(bin).unwrap();
            let placement = Mutex::new(());

            let results = musicbrainz.search("radiohead creep", "test").await.unwrap();
            let track = &results[0];
            println!("top result: {:#?}", track);
            assert_eq!(track.title, "Creep");

            let job_dir = root.join("work/job");
            let context = PipelineContext {
                tools: &tools,
                deezer: &deezer,
                musicbrainz: &musicbrainz,
                lyrics: None,
                placement: &placement,
                job_dir: job_dir.clone(),
                music_folder: root.join("music"),
                naming_template: None,
            };

            let emit = |state: DownloadState| match state {
                DownloadState::Downloading { progress: Some(p) } if p < 1.0 => {}
                state => println!("state: {:?}", state),
            };

            let result = match run_pipeline(context, track, None, &mut Cancel::never(), &emit).await.unwrap() {
                PipelineResult::Done(track) => track,
                PipelineResult::NeedsChoice(candidates) => panic!("no confident match: {:#?}", candidates),
            };
            println!("track: {:#?}", result);

            assert!(Path::new(&result.uri).is_file());
            assert!(result.uri.ends_with(".m4a"));
            assert_eq!(result.title, track.title);
            assert_eq!(result.musicbrainz_recording_id.as_deref(), Some(track.recording_id.as_str()));
            assert_eq!(result.isrc, track.isrc);
            assert!(result.year.is_some());
            assert!(result.album.is_some());
            assert!(!job_dir.exists(), "work dir should be cleaned up");

            let file = Probe::open(&result.uri).unwrap().read().unwrap();
            assert_eq!(file.primary_tag().unwrap().pictures().len(), 1, "cover art embedded");
        });
    }

    #[test]
    #[ignore = "network"]
    fn end_to_end_deezer_download() {
        let root = test_root("e2e-deezer");
        let bin = root.parent().unwrap().join("bin");

        crate::online::block_on(async {
            let musicbrainz = MusicBrainz::new().unwrap();
            let deezer = Deezer::new().unwrap();
            let tools = Tools::new(bin).unwrap();
            let placement = Mutex::new(());

            let track = deezer.search("radiohead creep", "test").await.unwrap().remove(0);
            assert_eq!(track.source, OnlineSource::Deezer);

            let context = PipelineContext {
                tools: &tools,
                deezer: &deezer,
                musicbrainz: &musicbrainz,
                lyrics: None,
                placement: &placement,
                job_dir: root.join("work/job"),
                music_folder: root.join("music"),
                naming_template: None,
            };

            let result = match run_pipeline(context, &track, None, &mut Cancel::never(), &|_| {}).await.unwrap() {
                PipelineResult::Done(track) => track,
                PipelineResult::NeedsChoice(candidates) => panic!("no confident match: {:#?}", candidates),
            };
            println!("track: {:#?}", result);

            assert!(result.uri.ends_with(".m4a"));
            assert_eq!(result.title, track.title);
            assert_eq!(result.musicbrainz_recording_id, None);
            assert!(result.isrc.is_some());
            assert!(result.year.is_some());
            assert!(result.album.is_some());

            let file = Probe::open(&result.uri).unwrap().read().unwrap();
            assert_eq!(file.primary_tag().unwrap().pictures().len(), 1, "cover art embedded");
        });
    }

    #[test]
    #[ignore = "network"]
    fn unmatched_track_offers_candidates_and_chosen_source_downloads() {
        use crate::online::musicbrainz::OnlineArtist;

        let root = test_root("choice");
        let bin = root.parent().unwrap().join("bin");

        crate::online::block_on(async {
            let musicbrainz = MusicBrainz::new().unwrap();
            let deezer = Deezer::new().unwrap();
            let tools = Tools::new(bin).unwrap();
            let placement = Mutex::new(());
            let context = || PipelineContext {
                tools: &tools,
                deezer: &deezer,
                musicbrainz: &musicbrainz,
                lyrics: None,
                placement: &placement,
                job_dir: root.join("work/job"),
                music_folder: root.join("music"),
                naming_template: None,
            };

            // A song that doesn't exist can't match confidently.
            let made_up = OnlineTrack {
                source: crate::online::track::OnlineSource::Musicbrainz,
                recording_id: "00000000-0000-0000-0000-000000000000".into(),
                title: "Quixotic Marmalade Lighthouse".into(),
                artist_credit: "Nobody In Particular".into(),
                artists: vec![OnlineArtist { id: "x".into(), name: "Nobody In Particular".into() }],
                disambiguation: None,
                length_ms: Some(200_000),
                isrc: None,
                release: None,
                cover_url: None,
                preview_url: None,
            };

            match run_pipeline(context(), &made_up, None, &mut Cancel::never(), &|_| {}).await.unwrap() {
                PipelineResult::NeedsChoice(candidates) => {
                    println!("{} candidates, first: {:?}", candidates.len(), candidates.first());
                    assert!(!candidates.is_empty());
                    assert!(candidates.iter().all(|c| c.url.starts_with("https://www.youtube.com/watch?v=")));
                    assert!(candidates.iter().all(|c| c.thumbnail_url.is_some()));
                }
                PipelineResult::Done(track) => panic!("unexpected match: {:?}", track),
            }

            // A chosen source skips matching entirely.
            let creep = musicbrainz.search("radiohead creep", "test").await.unwrap().remove(0);
            let matched = StdMutex::new(false);
            let emit = |state: DownloadState| {
                if matches!(state, DownloadState::Matching) {
                    *matched.lock().unwrap() = true;
                }
            };

            let source = youtube::validate_source_url("https://music.youtube.com/watch?v=9RfVp-GhKfs").unwrap();
            let result = run_pipeline(context(), &creep, Some(&source), &mut Cancel::never(), &emit).await.unwrap();

            let PipelineResult::Done(track) = result else { panic!("expected a download") };
            assert!(!*matched.lock().unwrap(), "matching should be skipped");
            assert!(Path::new(&track.uri).is_file());
            assert_eq!(track.musicbrainz_recording_id.as_deref(), Some(creep.recording_id.as_str()));
        });
    }

    /// Prints what the picker would offer for a real no-match case.
    #[test]
    #[ignore = "network"]
    fn print_choices_for_yoasobi_idol() {
        let root = test_root("yoasobi");
        let bin = root.parent().unwrap().join("bin");

        crate::online::block_on(async {
            let musicbrainz = MusicBrainz::new().unwrap();
            let tools = Tools::new(bin).unwrap().ensure().await.unwrap();
            let results = musicbrainz.search("yoasobi idol", "test").await.unwrap();

            for track in results.iter().take(2) {
                println!("\n{} by {} ({:?} ms)", track.title, track.artist_credit, track.length_ms);
                match youtube::find_match(&tools, track, &mut Cancel::never()).await.unwrap() {
                    MatchOutcome::Found(video) => println!("  matched: {} ({})", video.title, video.channel),
                    MatchOutcome::NoConfidentMatch(candidates) => {
                        for c in candidates {
                            println!("  {:>5?} | {:>6?}s | {} | {}", c.score.map(|s| s.round()), c.duration, c.title, c.channel);
                        }
                    }
                }
            }
        });
    }

    #[test]
    #[ignore = "network"]
    fn cancelling_mid_download_leaves_nothing_behind() {
        let root = test_root("cancel");
        let bin = root.parent().unwrap().join("bin");

        crate::online::block_on(async {
            let musicbrainz = MusicBrainz::new().unwrap();
            let deezer = Deezer::new().unwrap();
            let tools = Tools::new(bin).unwrap();
            let placement = Mutex::new(());

            let results = musicbrainz.search("led zeppelin stairway to heaven", "test").await.unwrap();
            let (sender, receiver) = watch::channel(false);

            let job_dir = root.join("work/job");
            let context = PipelineContext {
                tools: &tools,
                deezer: &deezer,
                musicbrainz: &musicbrainz,
                lyrics: None,
                placement: &placement,
                job_dir: job_dir.clone(),
                music_folder: root.join("music"),
                naming_template: None,
            };

            let emit = move |state: DownloadState| {
                if matches!(state, DownloadState::Downloading { .. }) {
                    let _ = sender.send(true);
                }
            };

            let outcome = run_pipeline(context, &results[0], None, &mut Cancel::new(receiver), &emit).await;

            assert!(matches!(outcome, Err(OnlineError::Cancelled)), "expected cancellation");
            assert!(!job_dir.exists(), "work dir should be cleaned up");
            assert_eq!(std::fs::read_dir(root.join("music")).unwrap().count(), 0);
        });
    }
}
