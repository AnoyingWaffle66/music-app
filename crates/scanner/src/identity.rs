use std::{fs, path::Path};

/// How much encoded audio a track id covers. Enough to tell any two
/// recordings or encodes apart, while reading only the start of each file.
const CONTENT_ID_BYTES: usize = 1024 * 1024;

fn short_hash(hash: blake3::Hash) -> String {
    hash.to_hex().as_str()[..32].to_string()
}

/// The id tracks had before ids were based on content: a hash of the file's
/// path. Still used for files whose audio can't be read, and to migrate
/// playlists, likes and the saved queue from old ids.
pub fn legacy_track_id(uri: &str) -> String {
    short_hash(blake3::hash(uri.as_bytes()))
}

/// Identifies a song by its encoded audio: a hash of the first
/// [`CONTENT_ID_BYTES`] of the default track's packets, plus its sample rate
/// and length. Tags and embedded covers live outside the packets, so editing
/// them keeps the id; moving, renaming or copying the file to another device
/// keeps it too. Replacing the audio (a re-download) changes it.
///
/// None when the file can't be demuxed.
pub fn content_track_id(path: &Path) -> Option<String> {
    use symphonia05::core::{
        formats::FormatOptions, io::MediaSourceStream, meta::MetadataOptions, probe::Hint,
    };

    let file = fs::File::open(path).ok()?;
    let stream = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(extension) = path.extension().and_then(|ext| ext.to_str()) {
        hint.with_extension(extension);
    }

    let mut format = symphonia05::default::get_probe()
        .format(
            &hint,
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .ok()?
        .format;

    let track = format.default_track()?;
    let audio_track = track.id;

    let mut hasher = blake3::Hasher::new();
    hasher.update(b"music-track-v1\0");
    hasher.update(&track.codec_params.sample_rate.unwrap_or(0).to_le_bytes());
    hasher.update(&track.codec_params.n_frames.unwrap_or(0).to_le_bytes());

    let mut hashed = 0;

    while hashed < CONTENT_ID_BYTES {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            // End of stream, or data past the audio that isn't a packet.
            Err(_) => break,
        };

        if packet.track_id() != audio_track {
            continue;
        }

        hasher.update(&packet.data);
        hashed += packet.data.len();
    }

    // A file with no audio packets has nothing to identify it by.
    (hashed > 0).then(|| short_hash(hasher.finalize()))
}

/// The id for the file at `path`: its content id, or the path-based id when
/// the audio can't be read.
pub fn track_id_for(path: &Path) -> String {
    content_track_id(path).unwrap_or_else(|| legacy_track_id(&path.to_string_lossy()))
}
