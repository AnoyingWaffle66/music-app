//! Deleting a song from the library: its file goes to the Recycle Bin (or is
//! removed for good when asked), and artist/album folders left empty are
//! cleaned up. Playlists and likes keep pointing at the song's id, so the
//! frontend can show it as deleted and restore it to its place later.

use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DeleteError {
    /// Moving to the Recycle Bin failed; deleting permanently may still work.
    Trash { message: String },
    Other { message: String },
}

impl DeleteError {
    pub fn other(message: impl Into<String>) -> Self {
        Self::Other { message: message.into() }
    }
}

/// Retries `operation` briefly: right after the player releases a file,
/// Windows can still report it as in use for a moment.
fn with_retry<E>(mut operation: impl FnMut() -> Result<(), E>) -> Result<(), E> {
    const ATTEMPTS: u32 = 20;

    for _ in 1..ATTEMPTS {
        if operation().is_ok() {
            return Ok(());
        }

        thread::sleep(Duration::from_millis(50));
    }

    operation()
}

/// Removes `dir` and its parents while they are empty, stopping at (and never
/// removing) `root`.
fn remove_empty_parents(mut dir: PathBuf, root: &Path) {
    while dir.starts_with(root) && dir != root {
        // Fails (and stops) when the folder isn't empty.
        if fs::remove_dir(&dir).is_err() {
            return;
        }

        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => return,
        }
    }
}

/// Deletes the song at `path`, which must be inside `music_folder`: to the
/// Recycle Bin, or for good when `permanent`. Removes artist/album folders
/// it leaves empty. Callers release the file from the player first.
pub fn delete_file(path: &Path, music_folder: &Path, permanent: bool) -> Result<(), DeleteError> {
    let folder = music_folder
        .canonicalize()
        .map_err(|_| DeleteError::other("Music folder not found."))?;

    let file = match path.canonicalize() {
        Ok(file) => file,
        // Already gone (e.g. deleted outside the app): nothing to remove.
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(DeleteError::other(format!("Couldn't find the song's file: {}", error))),
    };

    if !file.starts_with(&folder) {
        return Err(DeleteError::other("Only songs in the music folder can be deleted."));
    }

    if !file.is_file() {
        return Err(DeleteError::other("That isn't a song file."));
    }

    if permanent {
        with_retry(|| match fs::remove_file(&file) {
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            result => result,
        })
        .map_err(|error| DeleteError::other(format!("Couldn't delete the song: {}", error)))?;
    } else {
        // The original path: the shell's Recycle Bin API doesn't accept the
        // `\\?\` form that `canonicalize` produces on Windows.
        with_retry(|| if file.exists() { trash::delete(path) } else { Ok(()) })
            .map_err(|error| DeleteError::Trash {
                message: format!("Couldn't move the song to the Recycle Bin: {}", error),
            })?;
    }

    delete_lyrics(path, permanent);

    if let Some(parent) = file.parent() {
        remove_empty_parents(parent.to_path_buf(), &folder);
    }

    Ok(())
}

/// Removes the song's `.lrc` along with it, the same way. The song is gone
/// either way, so a failure here is only logged.
fn delete_lyrics(song: &Path, permanent: bool) {
    let lyrics = crate::lyrics::sidecar_path(song);
    if !lyrics.is_file() {
        return;
    }

    let result = if permanent {
        with_retry(|| fs::remove_file(&lyrics)).map_err(|error| error.to_string())
    } else {
        trash::delete(&lyrics).map_err(|error| error.to_string())
    };

    if let Err(error) = result {
        eprintln!("Couldn't delete {}: {}", lyrics.display(), error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("music-app-delete-{}-{}", name, uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn deletes_permanently_and_removes_empty_folders() {
        let root = temp_dir("permanent");
        let album = root.join("Artist").join("Album");
        fs::create_dir_all(&album).unwrap();
        let song = album.join("01 - Song.m4a");
        fs::write(&song, b"audio").unwrap();

        delete_file(&song, &root, true).unwrap();

        assert!(!song.exists());
        assert!(!root.join("Artist").exists());
        assert!(root.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn deletes_the_songs_lyrics_too() {
        let root = temp_dir("lyrics");
        let album = root.join("Artist").join("Album");
        fs::create_dir_all(&album).unwrap();
        let song = album.join("Song.mp3");
        fs::write(&song, b"x").unwrap();
        fs::write(album.join("Song.lrc"), b"[00:01.00] hi").unwrap();

        delete_file(&song, &root, true).unwrap();

        assert!(!album.join("Song.lrc").exists());
        assert!(!root.join("Artist").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn keeps_folders_that_still_have_songs() {
        let root = temp_dir("keep");
        let album = root.join("Artist").join("Album");
        fs::create_dir_all(&album).unwrap();
        let song = album.join("01.m4a");
        fs::write(&song, b"audio").unwrap();
        fs::write(album.join("02.m4a"), b"audio").unwrap();

        delete_file(&song, &root, true).unwrap();

        assert!(album.join("02.m4a").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_file_is_not_an_error() {
        let root = temp_dir("missing");
        delete_file(&root.join("gone.m4a"), &root, true).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_files_outside_the_music_folder() {
        let root = temp_dir("root");
        let outside = temp_dir("outside");
        let song = outside.join("song.m4a");
        fs::write(&song, b"audio").unwrap();

        assert!(matches!(delete_file(&song, &root, true), Err(DeleteError::Other { .. })));
        assert!(song.exists());

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}
