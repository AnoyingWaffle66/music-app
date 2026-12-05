use std::{
    collections::{HashMap, HashSet, hash_map::Entry},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

use itertools::Itertools;
use rayon::iter::{IntoParallelIterator, ParallelIterator};
use symphonia::core::{
    formats::{Attachment, TrackType},
    meta::StandardVisualKey,
};
use uuid::Uuid;

use crate::metadata::{TrackMetadata, probe_media};
use crate::progress::{MultiProgressBar, ScanPhase};

const IMAGE_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "tiff", "tif", "avif",
];

#[derive(Clone, Copy, PartialEq, Eq)]
struct ImageName {
    id: Uuid,
    extension: &'static str,
}

impl ImageName {
    fn from_filename(name: &str) -> Option<Self> {
        let (id, extension) = name.rsplit_once('.')?;
        let id = Uuid::parse_str(id).ok()?;
        let extension = IMAGE_EXTENSIONS
            .iter()
            .copied()
            .find(|value| *value == extension)?;
        Some(Self { id, extension })
    }

    fn filename(self) -> String {
        format!("{}.{}", self.id, self.extension)
    }
}

#[derive(Clone, Copy)]
enum ArtworkFile {
    Image(ImageName),
    Pointer { id: Uuid, target: ImageName },
}

impl ArtworkFile {
    fn filename(self) -> String {
        match self {
            Self::Image(image) => image.filename(),
            Self::Pointer { id, .. } => format!("{id}.ptr"),
        }
    }

    fn link_target(self) -> ImageName {
        match self {
            Self::Image(image) | Self::Pointer { target: image, .. } => image,
        }
    }
}

struct FolderCover {
    path: PathBuf,
    extension: &'static str,
}

pub(crate) fn refresh_from_tracks(
    directory: &Path,
    tracks: &[&TrackMetadata<'_>],
    root: Option<&Path>,
    cover_root: Option<&Path>,
    progress: &dyn MultiProgressBar,
) -> io::Result<()> {
    fs::create_dir_all(directory)?;
    let mut tracks: Vec<_> = tracks
        .iter()
        .copied()
        .filter(|track| track.path.is_file())
        .collect();
    let artwork = progress.start(ScanPhase::UpdatingArtwork, Some(tracks.len() as u64));
    tracks.sort_unstable_by(|left, right| {
        (
            left.album_metadata.release_mbid,
            left.track_number,
            &left.path,
        )
            .cmp(&(
                right.album_metadata.release_mbid,
                right.track_number,
                &right.path,
            ))
    });

    let cached_images = cached_track_images(directory)?;
    let embedded = tracks
        .iter()
        .into_group_map_by(|track| track.track_mbid)
        .into_par_iter()
        .map(|(id, copies)| {
            let count = copies.len() as u64;
            let result = (|| {
                if let Some((image, modified)) = cached_images.get(&id)
                    && copies.iter().all(|track| track.last_modified <= *modified)
                {
                    return Ok(Some(*image));
                }
                for track in copies {
                    if let Some((extension, data)) = embedded_cover(&track.path)? {
                        let image = ImageName { id, extension };
                        write_cache_file(&directory.join(image.filename()), &data)?;
                        return Ok(Some(image));
                    }
                }
                Ok(None)
            })();
            artwork.advance(count);
            result
        })
        .collect::<io::Result<Vec<_>>>()?;
    let mut images: HashMap<_, _> = embedded
        .into_iter()
        .flatten()
        .map(|image| (image.id, ArtworkFile::Image(image)))
        .collect();

    // Resolve releases before creating track or artist fallbacks, so a release can
    // only fall back to artwork that already has a source.
    let mut folder_covers = HashMap::new();
    let folders = |path: &Path| {
        let folder = path.parent().unwrap_or(path);
        let disc = folder
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let parent = ["disc", "disk", "cd"]
            .iter()
            .find_map(|prefix| disc.strip_prefix(prefix))
            .map(|suffix| suffix.trim_start_matches([' ', '-', '_']))
            .filter(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
            .and_then(|_| folder.parent())
            .filter(|parent| root.is_some_and(|root| parent.starts_with(root)));
        parent
            .into_iter()
            .chain(std::iter::once(folder))
            .map(Path::to_path_buf)
            .collect::<Vec<_>>()
    };
    for folder in tracks.iter().flat_map(|track| folders(&track.path)) {
        if let Entry::Vacant(entry) = folder_covers.entry(folder) {
            let staged = root
                .zip(cover_root)
                .and_then(|(root, staged)| Some(staged.join(entry.key().strip_prefix(root).ok()?)));
            let local = find_folder_cover(entry.key())?;
            let cover = match staged.filter(|path| path.is_dir()) {
                Some(staged) if local.is_none() => find_folder_cover(&staged)?,
                _ => local,
            };
            entry.insert(cover);
        }
    }
    for album in
        tracks.chunk_by(|a, b| a.album_metadata.release_mbid == b.album_metadata.release_mbid)
    {
        let id = album[0].album_metadata.release_mbid;
        if images.contains_key(&id) {
            continue;
        }

        let folder_cover = album
            .iter()
            .flat_map(|track| folders(&track.path))
            .find_map(|folder| folder_covers.get(&folder)?.as_ref());

        let image = if let Some(cover) = folder_cover {
            let image = ImageName {
                id,
                extension: cover.extension,
            };
            write_cache_file(&directory.join(image.filename()), &fs::read(&cover.path)?)?;
            ArtworkFile::Image(image)
        } else if let Some(target) = album.iter().find_map(|track| images.get(&track.track_mbid)) {
            link_image(directory, id, target.link_target())?
        } else {
            continue;
        };
        images.insert(id, image);
    }

    let mut managed = HashSet::new();
    for track in tracks {
        let release = track.album_metadata.release_mbid;
        managed.insert(release);
        let cover = images.get(&release).copied();
        let ids = std::iter::once(track.track_mbid)
            .chain(track.artist_mbids.iter().copied())
            .chain(track.album_metadata.album_artist_mbids.iter().copied());
        for id in ids {
            managed.insert(id);
            if let (Some(target), Entry::Vacant(entry)) = (cover, images.entry(id)) {
                entry.insert(link_image(directory, id, target.link_target())?);
            }
        }
    }

    // Remove old formats and fallbacks for IDs seen in this pass. Leave other
    // cache files alone, including covers from libraries that are offline.
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some((stem, extension)) = name.to_str().and_then(|name| name.rsplit_once('.')) else {
            continue;
        };
        if (extension == "ptr" || IMAGE_EXTENSIONS.contains(&extension))
            && let Ok(id) = Uuid::parse_str(stem)
            && managed.contains(&id)
            && images
                .get(&id)
                .is_none_or(|image| name != image.filename().as_str())
            && !entry.file_type()?.is_dir()
        {
            fs::remove_file(entry.path())?;
        }
    }
    artwork.finish();
    Ok(())
}

fn embedded_cover(path: &Path) -> io::Result<Option<(&'static str, Box<[u8]>)>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let Ok(mut reader) = probe_media(path, file) else {
        return Ok(None);
    };
    let Some(audio_id) = reader
        .default_track(TrackType::Audio)
        .map(|track| u64::from(track.id))
    else {
        return Ok(None);
    };

    let mut metadata = reader.metadata();
    let mut fallback = None;
    while let Some(revision) = metadata.current() {
        let visuals = revision.media.visuals.iter().chain(
            revision
                .per_track
                .iter()
                .filter(|track| track.track_id == audio_id)
                .flat_map(|track| &track.metadata.visuals),
        );
        for visual in visuals {
            if let Some(extension) = image_extension(&visual.data) {
                if visual.usage == Some(StandardVisualKey::FrontCover) {
                    return Ok(Some((extension, visual.data.clone())));
                }
                if fallback.is_none() {
                    fallback = Some((extension, visual.data.clone()));
                }
            }
        }
        if metadata.pop().is_none() {
            break;
        }
    }
    Ok(fallback.or_else(|| {
        reader
            .attachments()
            .iter()
            .filter_map(|attachment| {
                let Attachment::File(attachment) = attachment else {
                    return None;
                };
                let rank = cover_file_rank(Path::new(&attachment.name))?;
                let extension = image_extension(&attachment.data)?;
                Some((rank, extension, &attachment.data))
            })
            .min_by_key(|(rank, _, _)| *rank)
            .map(|(_, extension, data)| (extension, data.clone()))
    }))
}

fn cover_file_rank(path: &Path) -> Option<usize> {
    let extension = path.extension()?.to_str()?;
    if !IMAGE_EXTENSIONS
        .iter()
        .any(|candidate| extension.eq_ignore_ascii_case(candidate))
    {
        return None;
    }
    let stem = path.file_stem()?.to_str()?;
    ["cover", "folder", "album", "front"]
        .iter()
        .position(|candidate| stem.eq_ignore_ascii_case(candidate))
}

pub fn is_album_cover_file(path: &Path) -> bool {
    cover_file_rank(path).is_some()
}

pub fn artwork_cache_path(directory: &Path, name: &str) -> Option<PathBuf> {
    let (id, extension) = name.rsplit_once('.')?;
    let legacy_hash = id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit());
    let uuid = id.len() == 36 && Uuid::parse_str(id).is_ok();
    ((uuid || legacy_hash) && IMAGE_EXTENSIONS.contains(&extension)).then(|| directory.join(name))
}

// A pointer contains exactly one image filename relative to the cache directory.
fn read_pointer(path: &Path) -> Option<ImageName> {
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut target = String::new();
    File::open(path)
        .ok()?
        .take(64)
        .read_to_string(&mut target)
        .ok()?;
    let image = ImageName::from_filename(&target)?;
    (target == image.filename()).then_some(image)
}

fn resolve_image(directory: &Path, path: PathBuf) -> io::Result<Option<PathBuf>> {
    if !path.is_file() {
        return Ok(None);
    }
    if !path.is_symlink() {
        return Ok(Some(path));
    }
    let root = directory.canonicalize()?;
    let target = path.canonicalize()?;
    let relative = target.strip_prefix(root).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "cached artwork points outside the artwork folder",
        )
    })?;
    Ok(Some(directory.join(relative)))
}

/// Resolves an artwork name to a readable image, including cached fallbacks.
pub fn resolve_artwork_cache_path(directory: &Path, name: &str) -> io::Result<Option<PathBuf>> {
    let Some(path) = artwork_cache_path(directory, name) else {
        return Ok(None);
    };
    if let Some(image) = resolve_image(directory, path)? {
        return Ok(Some(image));
    }
    if let Some(image) = ImageName::from_filename(name)
        && let Some(target) = read_pointer(&directory.join(format!("{}.ptr", image.id)))
        && target.extension == image.extension
    {
        return resolve_image(directory, directory.join(target.filename()));
    }
    Ok(None)
}

pub fn artwork_names(directory: &Path) -> io::Result<HashMap<Uuid, String>> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(error) => return Err(error),
    };
    let mut names = HashMap::new();
    for entry in entries {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some((id, extension)) = name.rsplit_once('.') else {
            continue;
        };
        let Ok(id) = Uuid::parse_str(id) else {
            continue;
        };
        if IMAGE_EXTENSIONS.contains(&extension) && entry.path().is_file() {
            names.insert(id, name);
        } else if extension == "ptr"
            && let Entry::Vacant(slot) = names.entry(id)
            && let Some(target) = read_pointer(&entry.path())
            && resolve_image(directory, directory.join(target.filename()))
                .is_ok_and(|image| image.is_some())
        {
            slot.insert(format!("{id}.{}", target.extension));
        }
    }
    Ok(names)
}

/// Finds original cached images. Artwork fallbacks are rebuilt on every scan.
fn cached_track_images(directory: &Path) -> io::Result<HashMap<Uuid, (ImageName, SystemTime)>> {
    let mut images = HashMap::<Uuid, (ImageName, SystemTime)>::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let Some(image) = entry
            .file_name()
            .to_str()
            .and_then(ImageName::from_filename)
        else {
            continue;
        };
        let metadata = entry.metadata()?;
        if metadata.is_file()
            && let Ok(modified) = metadata.modified()
        {
            let cached = images.entry(image.id).or_insert((image, modified));
            if (modified, image.extension) > (cached.1, cached.0.extension) {
                *cached = (image, modified);
            }
        }
    }
    Ok(images)
}

pub fn extract_and_cache_artwork(path: &Path, directory: &Path) -> io::Result<Option<PathBuf>> {
    let Ok(track) = TrackMetadata::new(path) else {
        return Ok(None);
    };
    fs::create_dir_all(directory)?;
    let cached = IMAGE_EXTENSIONS
        .iter()
        .filter_map(|extension| {
            let image = ImageName {
                id: track.track_mbid,
                extension,
            };
            let path = directory.join(image.filename());
            let metadata = path.symlink_metadata().ok()?;
            let modified = metadata.modified().ok()?;
            (metadata.is_file() && track.last_modified <= modified).then_some((modified, path))
        })
        .max();
    if let Some((_, path)) = cached {
        return Ok(Some(path));
    }
    let Some((extension, data)) = embedded_cover(path)? else {
        return Ok(None);
    };
    let image = ImageName {
        id: track.track_mbid,
        extension,
    };
    let cached = directory.join(image.filename());
    write_cache_file(&cached, &data)?;
    Ok(Some(cached))
}

fn find_folder_cover(folder: &Path) -> io::Result<Option<FolderCover>> {
    let mut candidates = Vec::new();
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        if let Some(rank) = cover_file_rank(&path)
            && path.is_file()
        {
            candidates.push((rank, path));
        }
    }
    candidates.sort_unstable();
    for (_, path) in candidates {
        let mut header = Vec::with_capacity(12);
        if File::open(&path)
            .and_then(|file| file.take(12).read_to_end(&mut header))
            .is_err()
        {
            continue;
        }
        if let Some(extension) = image_extension(&header) {
            let suffix = path
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default();
            let extension = match extension {
                "jpg" if suffix.eq_ignore_ascii_case("jpeg") => "jpeg",
                "tiff" if suffix.eq_ignore_ascii_case("tif") => "tif",
                _ => extension,
            };
            return Ok(Some(FolderCover { path, extension }));
        }
    }
    Ok(None)
}

fn image_extension(data: &[u8]) -> Option<&'static str> {
    match data {
        [0xff, 0xd8, 0xff, ..] => Some("jpg"),
        b if b.starts_with(b"\x89PNG\r\n\x1a\n") => Some("png"),
        b if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") => Some("gif"),
        b if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") => Some("webp"),
        b if b.starts_with(b"BM") => Some("bmp"),
        b if b.starts_with(b"II*\0") || b.starts_with(b"MM\0*") => Some("tiff"),
        b if matches!(b.get(4..12), Some(b"ftypavif" | b"ftypavis")) => Some("avif"),
        _ => None,
    }
}

fn write_cache_file(path: &Path, data: &[u8]) -> io::Result<()> {
    if path
        .symlink_metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() == data.len() as u64)
        && fs::read(path).is_ok_and(|current| current == data)
    {
        return Ok(());
    }
    let mut staged = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    staged.write_all(data)?;
    staged.persist(path)?;
    Ok(())
}

fn link_image(directory: &Path, id: Uuid, target: ImageName) -> io::Result<ArtworkFile> {
    let image = ImageName {
        id,
        extension: target.extension,
    };
    let path = directory.join(image.filename());
    let target_name = target.filename();
    let relative_target = Path::new(&target_name);
    if path
        .read_link()
        .is_ok_and(|current| current == relative_target)
    {
        return Ok(ArtworkFile::Image(image));
    }

    let pointer = ArtworkFile::Pointer { id, target };
    let pointer_path = directory.join(pointer.filename());
    if read_pointer(&pointer_path) == Some(target) {
        return Ok(pointer);
    }

    let linked = tempfile::tempdir_in(directory).and_then(|staged| {
        let link = staged.path().join("cover");
        symlink_file(relative_target, &link)?;
        if path.is_dir() {
            return Err(io::ErrorKind::IsADirectory.into());
        }
        fs::rename(link, path)
    });
    if linked.is_ok() {
        Ok(ArtworkFile::Image(image))
    } else {
        write_cache_file(&pointer_path, target_name.as_bytes())?;
        Ok(pointer)
    }
}

#[cfg(unix)]
use std::os::unix::fs::symlink as symlink_file;
#[cfg(windows)]
use std::os::windows::fs::symlink_file;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SongsDb;

    const WAVE: &[u8] = b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x02\0\0\0\0\0";
    const EMBEDDED_PNG: &[u8] = b"\x89PNG\r\n\x1a\nembedded cover";
    #[cfg(unix)]
    const FOLDER_JPEG: &[u8] = b"\xff\xd8\xfffolder cover";

    fn wave_with_cover() -> Vec<u8> {
        let mut picture = b"\0image/png\0\x03\0".to_vec();
        picture.extend_from_slice(EMBEDDED_PNG);

        let mut tag = b"ID3\x03\0\0\0\0\0".to_vec();
        tag.push(u8::try_from(10 + picture.len()).unwrap());
        tag.extend_from_slice(b"APIC");
        tag.extend_from_slice(&(picture.len() as u32).to_be_bytes());
        tag.extend_from_slice(b"\0\0");
        tag.extend_from_slice(&picture);
        tag.extend_from_slice(WAVE);
        tag
    }

    #[cfg(unix)]
    #[test]
    fn scan_refreshes_mbid_artwork_and_relative_fallbacks() {
        let temp = tempfile::tempdir().unwrap();
        let cache = temp.path().join("cache");
        let artwork = cache.join("artwork");
        fs::create_dir_all(&artwork).unwrap();
        let unrelated = artwork.join("unrelated.jpg");
        fs::write(&unrelated, FOLDER_JPEG).unwrap();
        let root = temp.path().join("music");
        let album = root.join("album");
        fs::create_dir_all(&album).unwrap();
        let embedded_track = album.join("embedded.wav");
        let other_track = album.join("other.wav");
        let folder_cover = album.join("Folder.jpeg");
        fs::write(&embedded_track, wave_with_cover()).unwrap();
        fs::write(&other_track, WAVE).unwrap();
        fs::write(&folder_cover, FOLDER_JPEG).unwrap();

        let db = SongsDb::open_in(&cache).unwrap();
        db.scan(&root).unwrap();
        let embedded = db.get_file_metadata(&embedded_track).unwrap().unwrap();
        let other = db.get_file_metadata(&other_track).unwrap().unwrap();
        let release = embedded.get().album_metadata.release_mbid;
        let embedded = embedded.get().track_mbid;
        let other_id = other.get().track_mbid;
        let artist = other.get().artist_mbids[0];
        let album_artist = other.get().album_metadata.album_artist_mbids[0];
        let file = |id, extension| artwork.join(format!("{id}.{extension}"));
        let assert_link = |id, extension, target| {
            assert_eq!(
                fs::read_link(file(id, extension)).unwrap(),
                PathBuf::from(format!("{target}.{extension}"))
            );
        };

        assert!(file(embedded, "png").symlink_metadata().unwrap().is_file());
        assert_eq!(fs::read(file(embedded, "png")).unwrap(), EMBEDDED_PNG);
        assert!(file(release, "jpeg").symlink_metadata().unwrap().is_file());
        assert_eq!(fs::read(file(release, "jpeg")).unwrap(), FOLDER_JPEG);
        for id in [other_id, artist, album_artist] {
            assert_link(id, "jpeg", release);
        }

        // The root mtime stays the same when removing a cover in a nested folder.
        fs::remove_file(&folder_cover).unwrap();
        db.scan(&root).unwrap();
        assert_link(release, "png", embedded);
        for id in [other_id, artist, album_artist] {
            assert_link(id, "png", release);
            assert_eq!(fs::read(file(id, "png")).unwrap(), EMBEDDED_PNG);
        }
        for id in [release, other_id, artist, album_artist] {
            assert!(file(id, "jpeg").symlink_metadata().is_err());
        }

        // A replacement with the same extension must replace the link itself.
        let png_cover = album.join("cover.png");
        let png_data = b"\x89PNG\r\n\x1a\nnew folder cover";
        fs::write(&png_cover, png_data).unwrap();
        db.scan(&root).unwrap();
        assert!(file(release, "png").symlink_metadata().unwrap().is_file());
        assert_eq!(fs::read(file(release, "png")).unwrap(), png_data);
        assert_eq!(fs::read(file(embedded, "png")).unwrap(), EMBEDDED_PNG);

        // Removing the originals clears their old fallbacks on the next scan.
        fs::remove_file(png_cover).unwrap();
        fs::write(&embedded_track, WAVE).unwrap();
        db.scan(&root).unwrap();
        assert_eq!(fs::read_dir(artwork).unwrap().count(), 1);
        assert_eq!(fs::read(unrelated).unwrap(), FOLDER_JPEG);
    }

    #[test]
    fn scan_writes_and_refreshes_pointers_when_links_fail() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("music");
        let cache = temp.path().join("cache");
        let artwork = cache.join("artwork");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&artwork).unwrap();
        let embedded_track = root.join("embedded.wav");
        let other_track = root.join("other.wav");
        fs::write(&embedded_track, WAVE).unwrap();
        fs::write(&other_track, WAVE).unwrap();
        let db = SongsDb::open_in(&cache).unwrap();
        db.scan(&root).unwrap();

        let other = db.get_file_metadata(&other_track).unwrap().unwrap();
        let other = other.get();
        let release = other.album_metadata.release_mbid;
        let ids = HashSet::from([
            release,
            other.track_mbid,
            other.artist_mbids[0],
            other.album_metadata.album_artist_mbids[0],
        ]);
        // Occupied destinations force the fallback even on systems with symlinks.
        for id in &ids {
            fs::create_dir(artwork.join(format!("{id}.png"))).unwrap();
        }

        fs::write(&embedded_track, wave_with_cover()).unwrap();
        let source = TrackMetadata::new(&embedded_track).unwrap().track_mbid;
        db.scan(&root).unwrap();
        let source_name = format!("{source}.png");
        assert_eq!(fs::read(artwork.join(&source_name)).unwrap(), EMBEDDED_PNG);
        let names = artwork_names(&artwork).unwrap();
        for id in &ids {
            let pointer = artwork.join(format!("{id}.ptr"));
            assert_eq!(
                fs::read_to_string(&pointer).unwrap_or_else(|error| panic!(
                    "could not read {}: {error}",
                    pointer.display()
                )),
                source_name
            );
            let name = &names[id];
            assert_eq!(name, &format!("{id}.png"));
            let resolved = resolve_artwork_cache_path(&artwork, name).unwrap().unwrap();
            assert_eq!(fs::read(resolved).unwrap(), EMBEDDED_PNG);
        }

        // A folder cover replaces the release pointer and redirects its fallbacks.
        fs::remove_dir(artwork.join(format!("{release}.png"))).unwrap();
        let folder_cover = root.join("cover.png");
        let folder_data = b"\x89PNG\r\n\x1a\nfolder cover";
        fs::write(&folder_cover, folder_data).unwrap();
        db.scan(&root).unwrap();
        assert!(!artwork.join(format!("{release}.ptr")).exists());
        let path = resolve_artwork_cache_path(&artwork, &names[&other.track_mbid])
            .unwrap()
            .unwrap();
        assert_eq!(fs::read(path).unwrap(), folder_data);

        fs::remove_file(embedded_track).unwrap();
        fs::remove_file(folder_cover).unwrap();
        db.scan(&root).unwrap();
        for id in ids {
            assert!(!artwork.join(format!("{id}.ptr")).exists());
            assert!(
                resolve_artwork_cache_path(&artwork, &names[&id])
                    .unwrap()
                    .is_none()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn rebuilds_a_rejected_schema_and_drops_deleted_index_entries() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("music");
        let nested = root.join("nested");
        let cache = temp.path().join("cache");
        let database = cache.join("library-db");
        fs::create_dir_all(&nested).unwrap();
        let old_db = fjall::Database::builder(&database).open().unwrap();
        old_db
            .keyspace("old_library", Default::default)
            .unwrap()
            .insert("old", "value")
            .unwrap();
        drop(old_db);
        let obsolete = database.join("obsolete");
        fs::write(&obsolete, "old schema file").unwrap();

        let db = SongsDb::open_in(&cache).unwrap();
        assert!(!obsolete.exists());
        let zebra = nested.join("Zebra.wav");
        let apple = nested.join("apple.wav");
        fs::write(&zebra, WAVE).unwrap();
        db.scan(&root).unwrap();
        let mut different_audio = WAVE.to_vec();
        *different_audio.last_mut().unwrap() = 1;
        fs::write(&apple, different_audio).unwrap();
        let updates = std::sync::Mutex::new(Vec::new());
        let reporter =
            crate::progress::CallbackProgress(|update| updates.lock().unwrap().push(update));
        db.scan_with_progress(&root, None, &reporter).unwrap();
        let updates = updates.into_inner().unwrap();
        for (phase, total) in [
            (ScanPhase::DiscoveringFiles, None),
            (ScanPhase::ReadingTags, Some(2)),
            (ScanPhase::UpdatingIndex, Some(2)),
            (ScanPhase::UpdatingArtwork, Some(2)),
        ] {
            let mut phase_updates = updates.iter().filter(|update| update.phase == phase);
            let start = phase_updates.next().unwrap();
            let finish = phase_updates.last().unwrap();
            assert_eq!((start.position, start.total), (0, total));
            assert_eq!((finish.position, finish.total), (2, total));
        }
        let tracks = db.tracks().unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(
            tracks
                .iter()
                .map(|track| track.get().track_name.as_ref())
                .collect::<Vec<_>>(),
            ["apple", "Zebra"]
        );
        let deleted_id = tracks[1].get().id.clone();
        assert_ne!(tracks[0].get().id, deleted_id);
        assert!(db.get_track(&deleted_id).unwrap().is_some());

        fs::remove_file(zebra).unwrap();
        db.scan(&root).unwrap();
        assert_eq!(db.tracks().unwrap().count(), 1);
        assert!(db.get_track(&deleted_id).unwrap().is_none());
    }
}
