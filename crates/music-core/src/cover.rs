//! Editing a song in place: replacing its cover art.
//!
//! A cover edit embeds the image in the audio file and publishes it to the
//! track's artwork cache. The tag writer replaces the song atomically.

use std::{
    fs,
    net::{IpAddr, SocketAddr},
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

use crate::{
    library::{display_track, lock_library},
    storage::atomic_write,
    track::Track,
};

pub const MAX_COVER_BYTES: usize = 15 * 1024 * 1024;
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
pub fn detect_image(data: &[u8]) -> Option<MimeType> {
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

const MAX_REDIRECTS: usize = 5;
const NOT_PUBLIC: &str = "Only links to images on the internet are supported, not to this computer or its network.";

/// Whether `ip` is on the public internet: not this machine, a private or
/// shared network (LAN, Tailscale, carrier NAT), link-local (which includes
/// cloud metadata services), multicast or reserved.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            !(ip.is_unspecified()
                || ip.is_loopback()
                || ip.is_private()
                || ip.is_link_local()
                || ip.is_broadcast()
                || ip.is_multicast()
                || ip.is_documentation()
                || a == 0
                || (a == 100 && (64..128).contains(&b)) // shared / carrier NAT, Tailscale
                || (a == 192 && b == 0 && ip.octets()[2] == 0) // IETF protocol assignments
                || (a == 198 && (18..20).contains(&b)) // benchmarking
                || a >= 240) // reserved
        }
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() {
                return is_public_ip(IpAddr::V4(v4));
            }
            let first = ip.segments()[0];
            !(ip.is_unspecified()
                || ip.is_loopback()
                || ip.is_multicast()
                || (first & 0xfe00) == 0xfc00 // unique local
                || (first & 0xffc0) == 0xfe80 // link-local
                || (first & 0xffc0) == 0xfec0 // site-local (deprecated)
                || first == 0x2001 && ip.segments()[1] == 0x0db8 // documentation
                || first == 0x0064 && ip.segments()[1] == 0xff9b) // NAT64 (wraps IPv4)
        }
    }
}

/// `url`'s host as an address when it's written as one, else its name.
fn host_of(url: &reqwest::Url) -> Option<Result<IpAddr, &str>> {
    let host = url.host_str()?;
    // IPv6 literals come bracketed: `[::1]`.
    Some(host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>().map_err(|_| host))
}

/// The addresses `url`'s host has, refusing any that aren't public.
async fn public_addresses(url: &reqwest::Url) -> Result<Vec<SocketAddr>, String> {
    let port = url.port_or_known_default().ok_or("That isn't a valid link.")?;

    let addresses: Vec<SocketAddr> = match host_of(url) {
        Some(Ok(ip)) => vec![SocketAddr::new(ip, port)],
        Some(Err(domain)) => tokio::net::lookup_host((domain, port))
            .await
            .map_err(|_| format!("Couldn't find {}.", domain))?
            .collect(),
        None => return Err("That isn't a valid link.".into()),
    };

    if addresses.is_empty() {
        return Err("That link's site couldn't be found.".into());
    }
    if !addresses.iter().all(|address| is_public_ip(address.ip())) {
        return Err(NOT_PUBLIC.into());
    }

    Ok(addresses)
}

/// Downloads an image from a public link, following redirects only to
/// other public addresses. The addresses checked are the ones connected to,
/// so a name can't point somewhere else between the check and the request.
async fn fetch_image(url: &str) -> Result<Vec<u8>, String> {
    let mut url = reqwest::Url::parse(url.trim()).map_err(|_| "That isn't a valid link.".to_string())?;

    for _ in 0..=MAX_REDIRECTS {
        if !matches!(url.scheme(), "http" | "https") {
            return Err("Only http and https links are supported.".into());
        }

        let addresses = public_addresses(&url).await?;
        let mut builder = crate::http::client_builder()
            .timeout(COVER_DOWNLOAD_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy();
        if let Some(Err(domain)) = host_of(&url) {
            builder = builder.resolve_to_addrs(domain, &addresses);
        }
        let client = builder.build().map_err(|error| error.to_string())?;

        let mut response = client
            .get(url.clone())
            .send()
            .await
            .map_err(|error| format!("Couldn't download the image: {}", error))?;

        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or("The link redirected nowhere.")?;
            url = url.join(location).map_err(|_| "The link redirected to an invalid address.".to_string())?;
            continue;
        }

        if !response.status().is_success() {
            return Err(format!("Couldn't download the image (HTTP {}).", response.status().as_u16()));
        }

        let too_large = || "The image is too large (15 MB max).".to_string();

        if response.content_length().is_some_and(|length| length as usize > MAX_COVER_BYTES) {
            return Err(too_large());
        }

        // Read in pieces: a missing or false length mustn't let it grow past the cap.
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| format!("Couldn't download the image: {}", error))?
        {
            if bytes.len() + chunk.len() > MAX_COVER_BYTES {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }

        return Ok(bytes);
    }

    Err("The link redirected too many times.".into())
}

/// Renames, retrying briefly: right after the player releases a file,
/// Windows can still report it as in use for a moment.
pub fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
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
pub fn sibling_temp(path: &Path, suffix: &str) -> PathBuf {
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

fn publish_cover(directory: &Path, mbid: uuid::Uuid, extension: &str, data: &[u8]) -> Result<PathBuf, String> {
    let stem = mbid.to_string();
    let name = format!("{stem}.{extension}");
    let pointer = format!("{stem}.ptr");
    let path = directory.join(&name);
    atomic_write(&path, data)?;

    for entry in fs::read_dir(directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let filename = entry.file_name();
        let Some(previous) = filename.to_str() else { continue };
        if previous != name && previous.split_once('.').is_some_and(|(id, _)| id == stem)
            && (previous == pointer || scanner::artwork_cache_path(directory, previous).is_some())
            && !entry.file_type().map_err(|error| error.to_string())?.is_dir()
        {
            fs::remove_file(entry.path()).map_err(|error| error.to_string())?;
        }
    }
    Ok(path)
}

/// Embeds a new front cover in the song at `path`, from a local image or a
/// link. Only JPG and PNG are accepted. The frontend releases the file from
/// the player first if it's the current song.
pub async fn set_cover(
    path: String,
    source: CoverSource,
    artwork_cache_dir: PathBuf,
) -> Result<CoverResult, String> {
    let data = match source {
        CoverSource::File { path: image } => tokio::task::spawn_blocking(move || {
            fs::read(&image).map_err(|error| format!("Couldn't read the image: {}", error))
        })
        .await
        .map_err(|error| error.to_string())??,
        CoverSource::Url { url } => fetch_image(&url).await?,
    };

    let (data, mime) = check_image(data)?;

    tokio::task::spawn_blocking(move || {
        let _guard = lock_library()?;
        let path = PathBuf::from(path);
        let extension = if mime == MimeType::Png { "png" } else { "jpg" };

        write_cover(&path, data.clone(), mime)?;

        let metadata = scanner::metadata::TrackMetadata::new(&path)
            .map_err(|error| format!("The song couldn't be read back: {error}"))?;
        let artwork_path = publish_cover(&artwork_cache_dir, metadata.track_mbid, extension, &data)?;
        let artwork = scanner::artwork_names(&artwork_cache_dir).map_err(|error| error.to_string())?;
        let track = display_track(&metadata, &artwork);

        Ok(CoverResult { track, artwork_path: Some(artwork_path.to_string_lossy().into_owned()) })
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
    fn only_public_addresses_count_as_public() {
        let public = |s: &str| is_public_ip(s.parse().unwrap());

        for ok in ["1.1.1.1", "93.184.216.34", "2606:4700::1111", "::ffff:8.8.8.8"] {
            assert!(public(ok), "{}", ok);
        }
        for blocked in [
            "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.10", "169.254.169.254", "100.91.1.124",
            "0.0.0.0", "255.255.255.255", "224.0.0.1", "240.0.0.1", "::1", "::", "fe80::1", "fd7a:115c:a1e0::1",
            "::ffff:127.0.0.1", "64:ff9b::7f00:1",
        ] {
            assert!(!public(blocked), "{}", blocked);
        }
    }

    #[tokio::test]
    async fn links_to_this_machine_or_its_network_are_refused() {
        for url in [
            "http://127.0.0.1:4600/api/info",
            "http://localhost/cover.png",
            "http://[::1]/cover.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://192.168.1.1/cover.jpg",
        ] {
            assert_eq!(fetch_image(url).await.unwrap_err(), NOT_PUBLIC, "{}", url);
        }
        assert!(fetch_image("file:///etc/passwd").await.is_err());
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
