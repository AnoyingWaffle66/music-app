//! Editing a song in place: replacing its cover art.
//!
//! Tags in the audio file are the only source of truth, so the cover is
//! embedded in the file. Every write goes to a hidden copy next to the file
//! that is renamed over the original when done, so a failure never leaves a
//! half-written song behind.

use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use lofty::{
    config::WriteOptions,
    file::{AudioFile, TaggedFileExt},
    picture::{MimeType, Picture, PictureType},
    probe::Probe,
    tag::Tag,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{
    commands::music::{create_track, extract_and_cache_artwork},
    models::track::Track,
};

pub(crate) const MAX_COVER_BYTES: usize = 15 * 1024 * 1024;
const COVER_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CoverSource {
    File { path: String },
    Url { url: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverResult {
    pub track: Track,
    /// The new artwork in the artwork cache.
    pub artwork_path: Option<String>,
}

/// Detects JPEG/PNG from the first bytes. MP4 cover atoms only support these
/// (plus BMP), so other formats are rejected up front rather than silently
/// dropped by the tag writer.
pub(crate) fn detect_image(data: &[u8]) -> Option<MimeType> {
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(MimeType::Jpeg)
    } else if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some(MimeType::Png)
    } else {
        None
    }
}

fn check_image(data: Vec<u8>) -> Result<(Vec<u8>, MimeType), String> {
    if data.is_empty() {
        return Err("The image is empty.".into());
    }

    if data.len() > MAX_COVER_BYTES {
        return Err("The image is too large (15 MB max).".into());
    }

    let mime = detect_image(&data).ok_or("Only JPG and PNG images are supported.")?;

    Ok((data, mime))
}

async fn fetch_image(url: &str) -> Result<Vec<u8>, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "That isn't a valid link.".to_string())?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Only http and https links are supported.".into());
    }

    let client = reqwest::Client::builder()
        .timeout(COVER_DOWNLOAD_TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;

    let response = client
        .get(parsed)
        .send()
        .await
        .map_err(|error| format!("Couldn't download the image: {}", error))?;

    if !response.status().is_success() {
        return Err(format!("Couldn't download the image (HTTP {}).", response.status().as_u16()));
    }

    if response.content_length().is_some_and(|length| length as usize > MAX_COVER_BYTES) {
        return Err("The image is too large (15 MB max).".into());
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("Couldn't download the image: {}", error))?;

    Ok(bytes.to_vec())
}

/// Renames, retrying briefly: right after the player releases a file,
/// Windows can still report it as in use for a moment.
pub(crate) fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    const ATTEMPTS: u32 = 20;

    let mut attempt = 0;

    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error)
                if attempt + 1 < ATTEMPTS
                    && error.kind() == std::io::ErrorKind::PermissionDenied =>
            {
                attempt += 1;
                thread::sleep(Duration::from_millis(50));
            }
            Err(error) => return Err(error),
        }
    }
}

/// A hidden sibling of `path` with `suffix`, e.g. `.Song.mp3.cover.part`.
pub(crate) fn sibling_temp(path: &Path, suffix: &str) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "track".into());

    path.with_file_name(format!(".{}.{}", name, suffix))
}

/// Puts `cover` first among the pictures (the artwork lookup shows the first
/// one), replacing any existing front cover and keeping other pictures.
fn replace_cover(tag: &mut Tag, cover: Picture) {
    let mut others: Vec<Picture> = tag
        .pictures()
        .iter()
        .filter(|picture| picture.pic_type() != PictureType::CoverFront)
        .cloned()
        .collect();

    // With no picture marked as the front cover, the first one is what the
    // app shows, so that one is the one being replaced.
    let had_front = tag.pictures().iter().any(|picture| picture.pic_type() == PictureType::CoverFront);
    if !had_front && !others.is_empty() {
        others.remove(0);
    }

    while !tag.pictures().is_empty() {
        tag.remove_picture(0);
    }

    tag.push_picture(cover);

    for picture in others {
        tag.push_picture(picture);
    }
}

fn write_cover(path: &Path, data: Vec<u8>, mime: MimeType) -> Result<(), String> {
    if !path.is_file() {
        return Err("The song's file no longer exists.".into());
    }

    let temp = sibling_temp(path, "cover.part");
    let cleanup = |error: String| {
        let _ = fs::remove_file(&temp);
        error
    };

    fs::copy(path, &temp).map_err(|error| format!("Couldn't copy the song: {}", error))?;

    let result = (|| {
        let tag_error = |error: lofty::error::LoftyError| format!("Couldn't write the cover: {}", error);

        // The temp name has no audio extension, so detect the format from
        // the contents.
        let mut file = Probe::open(&temp)
            .map_err(tag_error)?
            .guess_file_type()
            .map_err(|error| format!("Couldn't read the song: {}", error))?
            .read()
            .map_err(tag_error)?;

        let tag_type = file.primary_tag_type();

        if file.tag(tag_type).is_none() {
            file.insert_tag(Tag::new(tag_type));
        }

        let tag = file.tag_mut(tag_type).ok_or("This file type can't store cover art.")?;
        replace_cover(tag, Picture::new_unchecked(PictureType::CoverFront, Some(mime), None, data));

        file.save_to_path(&temp, WriteOptions::default()).map_err(tag_error)?;

        rename_with_retry(&temp, path).map_err(|error| format!("Couldn't replace the song file: {}", error))
    })();

    result.map_err(cleanup)
}

/// Embeds a new front cover in the song at `path`, from a local image or a
/// link. Only JPG and PNG are accepted. The frontend releases the file from
/// the player first if it's the current song.
#[tauri::command]
pub async fn set_track_cover(
    app: AppHandle,
    path: String,
    source: CoverSource,
) -> Result<CoverResult, String> {
    let data = match source {
        CoverSource::File { path: image } => tauri::async_runtime::spawn_blocking(move || {
            fs::read(&image).map_err(|error| format!("Couldn't read the image: {}", error))
        })
        .await
        .map_err(|error| error.to_string())??,
        CoverSource::Url { url } => fetch_image(&url).await?,
    };

    let (data, mime) = check_image(data)?;

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Failed to locate application cache: {}", error))?
        .join("artwork");

    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(path);

        write_cover(&path, data, mime)?;

        let track = create_track(&path).ok_or("The song couldn't be read back.")?;
        let artwork_path = extract_and_cache_artwork(path, cache_dir)?;

        Ok(CoverResult { track, artwork_path })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_jpeg_and_png() {
        assert_eq!(detect_image(&[0xFF, 0xD8, 0xFF, 0xE0]), Some(MimeType::Jpeg));
        assert_eq!(
            detect_image(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]),
            Some(MimeType::Png)
        );
    }

    #[test]
    fn rejects_other_images() {
        assert_eq!(detect_image(b"RIFF\0\0\0\0WEBPVP8 "), None);
        assert_eq!(detect_image(b"GIF89a"), None);
        assert_eq!(detect_image(&[]), None);
        assert!(check_image(Vec::new()).is_err());
        assert!(check_image(b"GIF89a".to_vec()).is_err());
    }

    #[test]
    fn new_cover_goes_first_and_replaces_the_front() {
        let picture = |kind, byte| Picture::new_unchecked(kind, Some(MimeType::Png), None, vec![byte]);

        let mut tag = Tag::new(lofty::tag::TagType::Id3v2);
        tag.push_picture(picture(PictureType::Artist, 1));
        tag.push_picture(picture(PictureType::CoverFront, 2));

        replace_cover(&mut tag, picture(PictureType::CoverFront, 9));

        let data: Vec<u8> = tag.pictures().iter().map(|p| p.data()[0]).collect();
        assert_eq!(data, vec![9, 1]);
    }

    #[test]
    fn without_a_front_cover_the_first_picture_is_replaced() {
        let picture = |kind, byte| Picture::new_unchecked(kind, Some(MimeType::Png), None, vec![byte]);

        let mut tag = Tag::new(lofty::tag::TagType::Id3v2);
        tag.push_picture(picture(PictureType::Other, 1));
        tag.push_picture(picture(PictureType::Artist, 2));

        replace_cover(&mut tag, picture(PictureType::CoverFront, 9));

        let data: Vec<u8> = tag.pictures().iter().map(|p| p.data()[0]).collect();
        assert_eq!(data, vec![9, 2]);
    }

    /// A tiny valid 16-bit mono WAV of silence.
    fn silent_wav() -> Vec<u8> {
        let samples = 800u32;
        let data_len = samples * 2;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes()); // PCM
        bytes.extend_from_slice(&1u16.to_le_bytes()); // mono
        bytes.extend_from_slice(&8000u32.to_le_bytes());
        bytes.extend_from_slice(&16000u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_len.to_le_bytes());
        bytes.resize(bytes.len() + data_len as usize, 0);
        bytes
    }

    #[test]
    fn writes_cover_into_a_real_file_and_keeps_the_title() {
        use lofty::tag::Accessor;

        let dir = std::env::temp_dir().join(format!("cover-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let song = dir.join("Song.wav");
        fs::write(&song, silent_wav()).unwrap();

        let jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3];
        write_cover(&song, jpeg.clone(), MimeType::Jpeg).unwrap();

        // Give it a title, then replace the cover again: the title stays.
        {
            let mut file = Probe::open(&song).unwrap().read().unwrap();
            let tag_type = file.primary_tag_type();
            file.tag_mut(tag_type).unwrap().set_title("Kept".into());
            file.save_to_path(&song, WriteOptions::default()).unwrap();
        }

        let png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 7];
        write_cover(&song, png.clone(), MimeType::Png).unwrap();

        let file = Probe::open(&song).unwrap().read().unwrap();
        let tag = file.primary_tag().unwrap();
        assert_eq!(tag.title().as_deref(), Some("Kept"));
        assert_eq!(tag.pictures().len(), 1);
        assert_eq!(tag.pictures()[0].data(), png.as_slice());

        // No temp file left behind.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }
}
