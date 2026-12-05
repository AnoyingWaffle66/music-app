use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    fs, io,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use fjall::{
    CompressionType, Database, Keyspace, KeyspaceCreateOptions, Readable, config::CompressionPolicy,
};
use itertools::Itertools;
use rayon::prelude::*;
use uuid::Uuid;
use walkdir::WalkDir;
use yoke::CloneableCart;

use crate::{
    db_key::DbKey,
    metadata::{
        AggregateMetadata, AlbumMetadata, AlbumWithMetadata, AlbumYoke, DbKeyWithAggregate,
        TrackMetadata, TrackYoke,
    },
};

mod artwork;
pub mod db_key;
mod identity;
pub mod metadata;
mod musicbrainz;
pub mod progress;

use progress::{MultiProgressBar, NoProgress, ProgressBar, ScanPhase};

pub use artwork::{
    artwork_cache_path, artwork_names, extract_and_cache_artwork, is_album_cover_file,
    resolve_artwork_cache_path,
};
pub use fjall::Error;
pub use identity::{content_track_id, legacy_track_id, track_id_for};
pub type Slice = fjall::Slice;

pub const SUPPORTED_EXTENSIONS: &[&str] = &[
    "mp3", "flac", "wav", "ogg", "oga", "m4a", "aac", "aiff", "aif",
];

pub fn is_supported_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            SUPPORTED_EXTENSIONS
                .iter()
                .any(|supported| ext.eq_ignore_ascii_case(supported))
        })
}

#[repr(transparent)]
#[derive(Clone)]
pub struct StableBytes(bytes::Bytes);

impl Deref for StableBytes {
    type Target = [u8];

    fn deref(&self) -> &Self::Target {
        self.0.deref()
    }
}

unsafe impl stable_deref_trait::StableDeref for StableBytes {}
unsafe impl CloneableCart for StableBytes {}

const SCHEMA_KEYSPACE: &str = "schema";
const SCHEMA_VERSION: &[u8] = b"2";
const INDEX_KEYSPACES: &[&str] = &[
    "catalog",
    "files",
    "tracks",
    "track_ids",
    "release_tracks",
    "artist_tracks",
    "album_artist_tracks",
    "browse_artist_tracks",
    "year_tracks",
    "artist_names",
];

#[derive(Clone)]
pub struct SongsDb {
    db: Database,
    artwork_dir: PathBuf,
    scan_lock: Arc<Mutex<()>>,
    catalog: Keyspace,
    files: Keyspace,
    tracks: Keyspace,
    ids: Keyspace,
    release_tracks: Keyspace,
    artist_tracks: Keyspace,
    album_artist_tracks: Keyspace,
    browse_artist_tracks: Keyspace,
    year_tracks: Keyspace,
    artist_names: Keyspace,
}

fn keyspace_options() -> KeyspaceCreateOptions {
    KeyspaceCreateOptions::default()
        .expect_point_read_hits(true)
        .data_block_compression_policy(CompressionPolicy::all(CompressionType::Lz4))
}

pub fn db_dir() -> Result<PathBuf, fjall::Error> {
    Ok(dirs::cache_dir()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Cannot find cache dir"))?
        .join("music-app"))
}

fn invalid_schema() -> fjall::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "incompatible scanner database schema",
    )
    .into()
}

fn can_reset(error: &fjall::Error) -> bool {
    matches!(
        error,
        fjall::Error::InvalidVersion(_)
            | fjall::Error::JournalRecovery(_)
            | fjall::Error::InvalidTag(_)
            | fjall::Error::InvalidTrailer
            | fjall::Error::Decompress(_)
            | fjall::Error::Unrecoverable
    ) || matches!(error, fjall::Error::Io(error) if error.kind() == io::ErrorKind::InvalidData)
}

impl SongsDb {
    pub fn open() -> Result<Self, fjall::Error> {
        Self::open_in(&db_dir()?)
    }

    fn open_in(base: &Path) -> Result<Self, fjall::Error> {
        Self::open_at(&base.join("library-db"), &base.join("artwork"))
    }

    /// The database must occupy a dedicated cache directory. An incompatible
    /// database is discarded so the next scan can rebuild it from the music files.
    pub fn open_at(path: &Path, artwork_dir: &Path) -> Result<Self, fjall::Error> {
        if fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_symlink()) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "scanner database directory is a symlink",
            )
            .into());
        }
        match Self::open_database(path, artwork_dir) {
            Err(error) if can_reset(&error) => {
                fs::remove_dir_all(path)?;
                Self::open_database(path, artwork_dir)
            }
            result => result,
        }
    }

    fn open_database(path: &Path, artwork_dir: &Path) -> Result<Self, fjall::Error> {
        let had_files = match fs::read_dir(path) {
            Ok(mut entries) => entries.next().transpose()?.is_some(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error.into()),
        };
        let db = Database::builder(path).open()?;
        let fresh = db.list_keyspace_names().is_empty();
        if fresh && had_files {
            return Err(invalid_schema());
        }
        let schema = db.keyspace(SCHEMA_KEYSPACE, keyspace_options)?;
        if !fresh
            && (!schema
                .get(b"version")?
                .is_some_and(|version| version.as_ref() == SCHEMA_VERSION)
                || INDEX_KEYSPACES.iter().any(|name| !db.keyspace_exists(name)))
        {
            return Err(invalid_schema());
        }
        let open = |name| db.keyspace(name, keyspace_options);
        let database = Self {
            catalog: open("catalog")?,
            files: open("files")?,
            tracks: open("tracks")?,
            ids: open("track_ids")?,
            release_tracks: open("release_tracks")?,
            artist_tracks: open("artist_tracks")?,
            album_artist_tracks: open("album_artist_tracks")?,
            browse_artist_tracks: open("browse_artist_tracks")?,
            year_tracks: open("year_tracks")?,
            artist_names: open("artist_names")?,
            db,
            artwork_dir: artwork_dir.to_owned(),
            scan_lock: Arc::new(Mutex::new(())),
        };
        if fresh {
            schema.insert(b"version", SCHEMA_VERSION)?;
        }
        Ok(database)
    }

    pub fn scan(&self, directory: impl AsRef<Path>) -> Result<(), fjall::Error> {
        self.scan_with_covers(directory.as_ref(), None)
    }

    pub fn scan_with_covers(
        &self,
        directory: &Path,
        cover_root: Option<&Path>,
    ) -> Result<(), fjall::Error> {
        self.scan_with_progress(directory, cover_root, &NoProgress)
    }

    pub fn scan_with_progress(
        &self,
        directory: &Path,
        cover_root: Option<&Path>,
        progress: &dyn MultiProgressBar,
    ) -> Result<(), fjall::Error> {
        let _guard = self
            .scan_lock
            .lock()
            .map_err(|_| io::Error::other("scanner lock was poisoned"))?;
        let root = dunce::canonicalize(directory)?;
        if !root.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "music path is not a directory",
            )
            .into());
        }

        let discovery = progress.start(ScanPhase::DiscoveringFiles, None);
        let previous = self
            .db
            .snapshot()
            .iter(&self.files)
            .map(|entry| {
                let track = TrackYoke::new(entry.value()?.into())?;
                Ok((track.get().path.to_path_buf(), track))
            })
            .collect::<Result<HashMap<_, _>, fjall::Error>>()?;

        // Walk every directory so edits and removals in nested directories
        // are detected even when their parents' modification times are unchanged.
        let files: Vec<_> = WalkDir::new(&root)
            .into_iter()
            .filter_entry(|entry| {
                entry.depth() == 0 || !entry.file_name().to_string_lossy().starts_with('.')
            })
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_file() && is_supported_audio_file(entry.path()))
            .inspect(|_| discovery.advance(1))
            .collect();
        discovery.finish();

        let reading = progress.start(ScanPhase::ReadingTags, Some(files.len() as u64));
        let mut tracks: Vec<_> = files
            .into_par_iter()
            .filter_map(|entry| {
                let result = (|| {
                    let path = entry.path();
                    let file = entry.metadata().ok()?;
                    if let Some(track) = previous.get(path)
                        && file.len() == track.get().size
                        && file.modified().ok() == Some(track.get().last_modified)
                    {
                        Some((false, track.get().clone()))
                    } else {
                        TrackMetadata::new(path).ok().map(|track| (true, track))
                    }
                })();
                reading.advance(1);
                result
            })
            .collect();
        reading.finish();

        let changed = tracks.len() != previous.len() || tracks.iter().any(|(changed, _)| *changed);
        let indexing = progress.start(
            ScanPhase::UpdatingIndex,
            Some(if changed { tracks.len() as u64 } else { 0 }),
        );
        if changed {
            tracks.sort_unstable_by(|(_, a), (_, b)| a.path.cmp(&b.path));
            self.replace_index(&mut tracks, &root, indexing.as_ref())?;
        }
        indexing.finish();

        let tracks: Vec<_> = tracks.iter().map(|(_, track)| track).collect();
        artwork::refresh_from_tracks(
            &self.artwork_dir,
            &tracks,
            Some(&root),
            cover_root,
            progress,
        )?;
        Ok(())
    }

    fn replace_index(
        &self,
        records: &mut [(bool, TrackMetadata<'_>)],
        root: &Path,
        progress: &dyn ProgressBar,
    ) -> Result<(), fjall::Error> {
        let mut artists = HashMap::new();
        let mut album_artists = HashMap::new();
        let mut names_by_id = HashMap::new();
        for (_, track) in records.iter() {
            for (name, id) in track.artist_mbids() {
                artists.entry(name.to_string()).or_insert(*id);
                names_by_id.entry(*id).or_insert_with(|| name.to_string());
            }
            for id in &track.album_metadata.album_artist_mbids {
                album_artists
                    .entry(track.album_metadata.album_artist_name.to_string())
                    .or_insert(*id);
            }
        }

        let mut client = musicbrainz::Client::new();
        let mut album_names = HashMap::new();
        let mut duplicate_ids = HashSet::new();
        let mut album_summaries = BTreeMap::<Uuid, AlbumMetadata<'_>>::new();
        let mut artist_summaries = BTreeMap::<(String, Uuid), AggregateMetadata>::new();
        let mut album_artist_summaries = BTreeMap::<(String, Uuid), AggregateMetadata>::new();
        let mut years = BTreeMap::<i16, AggregateMetadata>::new();
        let mut batch = self.db.batch();

        for index in [
            &self.catalog,
            &self.files,
            &self.tracks,
            &self.ids,
            &self.release_tracks,
            &self.artist_tracks,
            &self.album_artist_tracks,
            &self.browse_artist_tracks,
            &self.year_tracks,
        ] {
            for entry in index.iter() {
                batch.remove(index, entry.key()?);
            }
        }

        for (_, track) in records.iter_mut() {
            track.id.clone_from(&track.content_id);
            if !duplicate_ids.insert(track.content_id.clone()) {
                let relative = track
                    .path
                    .strip_prefix(root)
                    .unwrap_or(&track.path)
                    .to_string_lossy()
                    .replace('\\', "/");
                track.id = legacy_track_id(&format!("{}\0{relative}", track.content_id));
            }

            if track.artist_mbids.is_empty() {
                track.artist_mbids.extend(track.artists.iter().map(|name| {
                    *artists.entry(name.to_string()).or_insert_with(|| {
                        Uuid::new_v5(&Uuid::new_v8(*b"artist_namespace"), name.as_bytes())
                    })
                }));
            }

            let album = &mut track.album_metadata;
            if album.album_artist_name == "Unknown" && track.artist_name != "Unknown" {
                album.album_artist_name = track.artist_name.clone();
            }
            if album.album_artist_mbids.is_empty() {
                let name = album.album_artist_name.as_ref();
                album.album_artist_mbids.push(
                    album_artists
                        .get(name)
                        .or_else(|| artists.get(name))
                        .copied()
                        .unwrap_or_else(|| {
                            Uuid::new_v5(&Uuid::new_v8(*b"album_artist_nsp"), name.as_bytes())
                        }),
                );
            }

            let album = &track.album_metadata;
            let release = album.release_mbid;
            let year = album.date.year();
            let path = DbKey::file_entry(&track.path)?.to_bytes()?;
            let title = track.track_name.to_lowercase();
            batch.insert(&self.files, path.clone(), encode(track)?);
            batch.insert(&self.ids, track.id.as_bytes(), path.clone());
            let mut title_key = title.as_bytes().to_vec();
            title_key.push(0);
            title_key.extend_from_slice(track.id.as_bytes());
            batch.insert(&self.tracks, title_key, path.clone());

            let mut order = track.track_number.0.to_be_bytes().to_vec();
            order.extend_from_slice(&track.track_number.1.to_be_bytes());
            order.extend_from_slice(title.as_bytes());
            order.push(0);
            order.extend_from_slice(track.id.as_bytes());
            batch.insert(
                &self.release_tracks,
                [release.as_bytes().as_slice(), &order].concat(),
                path.clone(),
            );
            let grouped_order = [
                album.release_name.to_lowercase().as_bytes(),
                &[0],
                release.as_bytes(),
                &order,
            ]
            .concat();

            match album_summaries.entry(release) {
                std::collections::btree_map::Entry::Occupied(mut entry) => {
                    accumulate(&mut entry.get_mut().aggregate_metadata, track.duration);
                }
                std::collections::btree_map::Entry::Vacant(entry) => {
                    entry.insert(album.clone());
                }
            }
            accumulate(
                years.entry(year).or_insert_with(empty_aggregate),
                track.duration,
            );
            batch.insert(
                &self.year_tracks,
                [&year.to_be_bytes()[..], &grouped_order].concat(),
                path.clone(),
            );

            let mut seen_artists = HashSet::new();
            for (name, id) in track.artist_mbids() {
                if seen_artists.insert(*id) {
                    let canonical_name = names_by_id.entry(*id).or_insert_with(|| name.to_string());
                    accumulate(
                        artist_summaries
                            .entry((canonical_name.clone(), *id))
                            .or_insert_with(empty_aggregate),
                        track.duration,
                    );
                    let key = [id.as_bytes().as_slice(), &grouped_order].concat();
                    batch.insert(&self.artist_tracks, key.clone(), path.clone());
                    batch.insert(&self.browse_artist_tracks, key, path.clone());
                }
            }
            let mut seen_album_artists = HashSet::new();
            for id in &track.album_metadata.album_artist_mbids {
                if !seen_album_artists.insert(*id) {
                    continue;
                }
                let name = if let Some(name) = album_names.get(id) {
                    name
                } else {
                    let name = if let Some(name) = names_by_id.get(id) {
                        name.clone()
                    } else if let Some(name) = self.artist_names.get(id.as_bytes())? {
                        String::from_utf8(name.to_vec()).map_err(io::Error::other)?
                    } else {
                        let tagged = track.album_metadata.album_artist_name.to_string();
                        // Locally generated artist UUIDs are version 5.
                        let name = if id.get_version_num() == 5 {
                            tagged
                        } else {
                            client.artist_name(*id).unwrap_or(tagged)
                        };
                        batch.insert(&self.artist_names, id.as_bytes(), name.as_bytes());
                        name
                    };
                    album_names.entry(*id).or_insert(name)
                };
                accumulate(
                    album_artist_summaries
                        .entry((name.clone(), *id))
                        .or_insert_with(empty_aggregate),
                    track.duration,
                );
                let key = [id.as_bytes().as_slice(), &grouped_order].concat();
                batch.insert(&self.album_artist_tracks, key.clone(), path.clone());
                batch.insert(&self.browse_artist_tracks, key, path.clone());
            }
            progress.advance(1);
        }

        for (id, album) in album_summaries {
            let key =
                DbKey::album_entry(Cow::Borrowed(&album.release_name), (0, 0), id).to_bytes()?;
            batch.insert(&self.catalog, key, encode(&album)?);
        }
        for ((name, id), aggregate) in artist_summaries {
            batch.insert(
                &self.catalog,
                DbKey::artist_entry(Cow::Owned(name), id).to_bytes()?,
                encode(&aggregate)?,
            );
        }
        for ((name, id), aggregate) in album_artist_summaries {
            batch.insert(
                &self.catalog,
                DbKey::album_artist_entry(Cow::Owned(name), id).to_bytes()?,
                encode(&aggregate)?,
            );
        }
        for (year, aggregate) in years {
            batch.insert(
                &self.catalog,
                DbKey::year_entry(year).to_bytes()?,
                encode(&aggregate)?,
            );
        }
        batch.commit()
    }

    pub fn albums(
        &self,
    ) -> Result<impl Iterator<Item = Result<AlbumWithMetadata, fjall::Error>> + use<'_>, fjall::Error>
    {
        Ok(self
            .db
            .snapshot()
            .prefix(&self.catalog, DbKey::album_entry_prefix().to_bytes()?)
            .map(|entry| {
                let (key, value) = entry.into_inner()?;
                Ok(AlbumWithMetadata::new(
                    DbKey::from_bytes_owned(key.into())?,
                    AlbumYoke::new(value.into())?,
                ))
            }))
    }

    fn aggregates(
        &self,
        prefix: DbKey<'_>,
    ) -> Result<
        impl Iterator<Item = Result<DbKeyWithAggregate, fjall::Error>> + use<'_>,
        fjall::Error,
    > {
        Ok(self
            .db
            .snapshot()
            .prefix(&self.catalog, prefix.to_bytes()?)
            .map(|entry| {
                let (key, value) = entry.into_inner()?;
                Ok(DbKeyWithAggregate::new(
                    DbKey::from_bytes_owned(key.into())?,
                    AggregateMetadata::try_from(value.as_ref())?,
                ))
            }))
    }

    pub fn artists(
        &self,
    ) -> Result<
        impl Iterator<Item = Result<DbKeyWithAggregate, fjall::Error>> + use<'_>,
        fjall::Error,
    > {
        self.aggregates(DbKey::artist_entry_prefix())
    }

    pub fn album_artists(
        &self,
    ) -> Result<
        impl Iterator<Item = Result<DbKeyWithAggregate, fjall::Error>> + use<'_>,
        fjall::Error,
    > {
        self.aggregates(DbKey::album_artist_entry_prefix())
    }

    pub fn browse_artists(&self) -> Result<Vec<(Uuid, String)>, fjall::Error> {
        let decode = |entry: Result<DbKeyWithAggregate, fjall::Error>| {
            let entry = entry?;
            match entry.db_key() {
                DbKey::ArtistEntry { name, mbid } | DbKey::AlbumArtistEntry { name, mbid } => {
                    Ok((*mbid, name.to_string()))
                }
                _ => Err(invalid_query("artist")),
            }
        };
        let artists = self.artists()?.map(decode).collect::<Result<Vec<_>, _>>()?;
        let album_artists = self
            .album_artists()?
            .map(decode)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(artists
            .into_iter()
            .merge_by(album_artists, |a, b| a.1 <= b.1)
            .unique_by(|entry| entry.0)
            .collect())
    }

    pub fn artist_releases_and_tracks(
        &self,
        id: Uuid,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        Ok(self.track_entries(&self.browse_artist_tracks, id.as_bytes()))
    }

    pub fn years(
        &self,
    ) -> Result<
        impl Iterator<Item = Result<DbKeyWithAggregate, fjall::Error>> + use<'_>,
        fjall::Error,
    > {
        Ok(self
            .aggregates(DbKey::year_entry_prefix())?
            .filter(|entry| {
                !matches!(
                    entry.as_ref().ok().map(DbKeyWithAggregate::db_key),
                    Some(DbKey::YearEntry { year: 0 })
                )
            }))
    }

    fn track_entries(
        &self,
        index: &Keyspace,
        prefix: &[u8],
    ) -> impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<> {
        let snapshot = self.db.snapshot();
        let files = self.files.clone();
        snapshot.prefix(index, prefix).map(move |entry| {
            let path = entry.value()?;
            let value = snapshot.get(&files, path)?.ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "track index points to a missing file record",
                )
            })?;
            Ok(TrackYoke::new(value.into())?)
        })
    }

    pub fn tracks(
        &self,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        Ok(self.track_entries(&self.tracks, b""))
    }

    pub fn get_file_metadata(&self, path: &Path) -> Result<Option<TrackYoke>, fjall::Error> {
        self.get_file_entry(DbKey::file_entry(path)?.to_bytes()?)
    }

    pub fn get_file_entry(
        &self,
        entry: impl AsRef<[u8]>,
    ) -> Result<Option<TrackYoke>, fjall::Error> {
        self.files
            .get(entry)?
            .map(|value| TrackYoke::new(value.into()).map_err(Into::into))
            .transpose()
    }

    pub fn get_track(&self, id: &str) -> Result<Option<TrackYoke>, fjall::Error> {
        let snapshot = self.db.snapshot();
        let Some(path) = snapshot.get(&self.ids, id)? else {
            return Ok(None);
        };
        snapshot
            .get(&self.files, path)?
            .map(|value| TrackYoke::new(value.into()).map_err(Into::into))
            .transpose()
    }

    pub fn get_album(
        &self,
        album: &DbKey<'_>,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        let DbKey::AlbumEntry { mbid, .. } = album else {
            return Err(invalid_query("album"));
        };
        Ok(self.track_entries(&self.release_tracks, mbid.as_bytes()))
    }

    pub fn get_artist(
        &self,
        artist: &DbKey<'_>,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        let DbKey::ArtistEntry { mbid, .. } = artist else {
            return Err(invalid_query("artist"));
        };
        self.get_artist_by_mbid(*mbid)
    }

    pub fn get_artist_by_mbid(
        &self,
        id: Uuid,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        Ok(self.track_entries(&self.artist_tracks, id.as_bytes()))
    }

    pub fn get_album_artist(
        &self,
        artist: &DbKey<'_>,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        let DbKey::AlbumArtistEntry { mbid, .. } = artist else {
            return Err(invalid_query("album artist"));
        };
        self.get_album_artist_by_mbid(*mbid)
    }

    pub fn get_album_artist_by_mbid(
        &self,
        id: Uuid,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        Ok(self.track_entries(&self.album_artist_tracks, id.as_bytes()))
    }

    pub fn get_year(
        &self,
        year: &DbKey<'_>,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        let DbKey::YearEntry { year } = year else {
            return Err(invalid_query("year"));
        };
        self.get_year_from_i16(*year)
    }

    pub fn get_year_from_i16(
        &self,
        year: i16,
    ) -> Result<impl Iterator<Item = Result<TrackYoke, fjall::Error>> + use<>, fjall::Error> {
        Ok(self.track_entries(&self.year_tracks, &year.to_be_bytes()))
    }

    pub fn get_artist_entries(
        &self,
        name: &str,
    ) -> Result<
        impl Iterator<Item = Result<DbKeyWithAggregate, fjall::Error>> + use<'_>,
        fjall::Error,
    > {
        self.aggregates(DbKey::artist_name_prefix(Cow::Borrowed(name)))
    }

    pub fn get_album_artist_entries(
        &self,
        name: &str,
    ) -> Result<
        impl Iterator<Item = Result<DbKeyWithAggregate, fjall::Error>> + use<'_>,
        fjall::Error,
    > {
        self.aggregates(DbKey::album_artist_name_prefix(Cow::Borrowed(name)))
    }
}

fn invalid_query(kind: &str) -> fjall::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        format!("the key is not a {kind} entry"),
    )
    .into()
}

fn encode(value: &impl serde::Serialize) -> io::Result<Vec<u8>> {
    postcard::to_allocvec(value).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

fn empty_aggregate() -> AggregateMetadata {
    AggregateMetadata {
        num_tracks: 0,
        len: None,
    }
}

fn accumulate(aggregate: &mut AggregateMetadata, duration: Option<std::time::Duration>) {
    aggregate.num_tracks += 1;
    if let Some(duration) = duration {
        *aggregate.len.get_or_insert_default() += duration;
    }
}
