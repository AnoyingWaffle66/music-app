import { useDeferredValue, useMemo, useState } from "react";
import type { Album, Artist } from "@music/library";
import { CardGrid } from "../../components/card-grid/CardGrid";
import { CoverArt } from "../../components/cover-art/CoverArt";
import { SearchIcon } from "../../components/icons/icons";
import type { TrackListRow } from "../../components/track-list/TrackList";
import { pluralize } from "../../format";
import { usePlayback } from "../../playback-context";
import { useAlbum, useAlbums, useArtist, useArtists, type ArtistKind } from "../../stores/browse";
import { useLibraryStore } from "../../stores/library-store";
import { navigate } from "../../stores/ui-store";
import { CollectionView } from "../playlist/CollectionPage";
import { PlaylistCard } from "../playlists/PlaylistsPage";
import { namedSource, playMenuItems } from "./browse-actions";
import "../pages.css";

const noExtraItems = () => [];

function useFilter<T>(items: T[], text: (item: T) => string) {
    const [filter, setFilter] = useState("");
    const deferred = useDeferredValue(filter);

    const shown = useMemo(() => {
        const words = deferred.toLowerCase().split(/\s+/).filter(Boolean);
        if (words.length === 0) return items;
        return items.filter(item => {
            const haystack = text(item).toLowerCase();
            return words.every(word => haystack.includes(word));
        });
    }, [items, deferred, text]);

    return { filter, setFilter, shown };
}

function FilterBox({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
    return (
        <label className="search-box">
            <SearchIcon />
            <input
                type="search"
                placeholder={label}
                value={value}
                onChange={event => onChange(event.target.value)}
                aria-label={label}
            />
        </label>
    );
}

/** What a list page shows when the library isn't there or has nothing to group. */
function useEmptyMessage(what: string): string {
    const status = useLibraryStore(state => state.status);
    const count = useLibraryStore(state => state.tracks.length);

    if (status === "scanning") return "Loading the library…";
    if (count === 0) return `No songs yet, so no ${what}.`;
    return `No ${what} match.`;
}

const albumText = (album: Album) => `${album.name} ${album.artist}`;
const artistText = (artist: Artist) => artist.name;

function AlbumCard({ album }: { album: Album }) {
    const { actions } = usePlayback();
    const source = namedSource(album.name);
    const artistKey = album.artistKey;

    return (
        <PlaylistCard
            title={album.name}
            subtitle={[album.year, album.artist].filter(Boolean).join(" · ")}
            cover={<CoverArt albumArt={album.albumArt} trackUri={album.tracks[0]?.uri} width={160} height={160} alt={`${album.name} cover`} />}
            page={{ name: "album", albumKey: album.key }}
            showMore
            onPlay={() => actions.library.playTracks(source, album.tracks, 0)}
            getContextMenuItems={() => [
                ...playMenuItems(album.name, album.tracks, actions.library),
                ...(artistKey
                    ? [{ label: "Go to artist", onSelect: () => navigate({ name: "album-artist", artistKey }) }]
                    : []),
            ]}
        />
    );
}

function ArtistCard({ artist, kind }: { artist: Artist; kind: ArtistKind }) {
    const { actions } = usePlayback();

    return (
        <PlaylistCard
            title={artist.name}
            subtitle={
                artist.albums > 0
                    ? `${pluralize(artist.albums, "album")} · ${pluralize(artist.tracks.length, "song")}`
                    : pluralize(artist.tracks.length, "song")
            }
            cover={<CoverArt albumArt={artist.artwork} trackUri={artist.tracks[0]?.uri} width={160} height={160} alt={artist.name} />}
            page={{ name: kind, artistKey: artist.key }}
            round
            showMore
            onPlay={() => actions.library.playTracks(namedSource(artist.name), artist.tracks, 0)}
            getContextMenuItems={() => playMenuItems(artist.name, artist.tracks, actions.library)}
        />
    );
}

/** Every album in the library, as a grid of covers. */
export function AlbumsPage() {
    const albums = useAlbums();
    const { filter, setFilter, shown } = useFilter(albums, albumText);
    const emptyMessage = useEmptyMessage("albums");

    return (
        <div className="page">
            <header className="page__header">
                <div>
                    <h1 className="page__title">Albums</h1>
                    <p className="page__subtitle">{pluralize(albums.length, "album")}</p>
                </div>
                <div className="page__header-actions">
                    <FilterBox value={filter} onChange={setFilter} label="Filter albums" />
                </div>
            </header>

            <CardGrid
                items={shown}
                getKey={album => album.key}
                renderCard={album => <AlbumCard album={album} />}
                emptyMessage={emptyMessage}
            />
        </div>
    );
}

/** Browse all artist credits or only album artist credits. */
export function ArtistsPage({ kind }: { kind: ArtistKind }) {
    const artists = useArtists(kind);
    const { filter, setFilter, shown } = useFilter(artists, artistText);
    const label = kind === "album-artist" ? "album artist" : "artist";
    const emptyMessage = useEmptyMessage(`${label}s`);

    return (
        <div className="page">
            <header className="page__header">
                <div>
                    <h1 className="page__title">{kind === "album-artist" ? "Album Artists" : "Artists"}</h1>
                    <p className="page__subtitle">{pluralize(artists.length, label)}</p>
                </div>
                <div className="page__header-actions">
                    <FilterBox value={filter} onChange={setFilter} label={`Filter ${label}s`} />
                </div>
            </header>

            <CardGrid
                items={shown}
                getKey={artist => artist.key}
                renderCard={artist => <ArtistCard artist={artist} kind={kind} />}
                emptyMessage={emptyMessage}
            />
        </div>
    );
}

function Gone({ message }: { message: string }) {
    return (
        <div className="page">
            <p className="page__subtitle">{message}</p>
        </div>
    );
}

const toRows = (tracks: Album["tracks"]): TrackListRow[] => tracks.map(track => ({ key: track.id, track }));

/** One album: its cover, artist and year, and its songs in album order. */
export function AlbumPage({ albumKey }: { albumKey: string }) {
    const album = useAlbum(albumKey);
    const { actions } = usePlayback();
    const rows = useMemo(() => toRows(album?.tracks ?? []), [album]);

    if (!album) return <Gone message="No songs from this album are in the library." />;

    const artistKey = album.artistKey;

    return (
        <CollectionView
            kind="Album"
            title={album.name}
            byline={
                <>
                    {artistKey ? (
                        <button
                            className="collection-header__link"
                            onClick={() => navigate({ name: "album-artist", artistKey })}
                        >
                            {album.artist}
                        </button>
                    ) : (
                        album.artist
                    )}
                    {album.year ? ` · ${album.year}` : ""}
                    {" · "}
                </>
            }
            cover={
                <CoverArt
                    albumArt={album.albumArt}
                    trackUri={album.tracks[0]?.uri}
                    width={168}
                    height={168}
                    className="collection-header__cover"
                    alt={`${album.name} cover`}
                />
            }
            rows={rows}
            source={namedSource(album.name)}
            emptyMessage="No songs from this album are in the library."
            extraMenuItems={noExtraItems}
            mainCount={rows.length}
            headerMenu={[
                {
                    label: "Add to queue",
                    onSelect: () => album.tracks.forEach(actions.library.addToQueue),
                },
            ]}
        />
    );
}

/** One artist: their albums, then all their songs. */
export function ArtistPage({ artistKey, kind }: { artistKey: string; kind: ArtistKind }) {
    const { artist, albums, songs } = useArtist(artistKey, kind);
    const { actions } = usePlayback();
    const rows = useMemo(() => toRows(songs), [songs]);

    if (!artist) return <Gone message="No songs by this artist are in the library." />;

    return (
        <CollectionView
            kind={kind === "album-artist" ? "Album Artist" : "Artist"}
            title={artist.name}
            byline={albums.length > 0 ? `${pluralize(albums.length, "album")} · ` : undefined}
            cover={
                <div className="collection-header__cover collection-header__cover--round">
                    <CoverArt albumArt={artist.artwork} trackUri={songs[0]?.uri} width={168} height={168} alt={artist.name} />
                </div>
            }
            rows={rows}
            source={namedSource(artist.name)}
            emptyMessage="No songs by this artist are in the library."
            extraMenuItems={noExtraItems}
            mainCount={rows.length}
            headerMenu={[
                {
                    label: "Add to queue",
                    onSelect: () => songs.forEach(actions.library.addToQueue),
                },
            ]}
            listHeading={albums.length > 0 ? "Songs" : undefined}
        >
            {albums.length > 0 && (
                <section className="artist-albums" aria-label="Albums">
                    <h2 className="artist-albums__heading">Albums</h2>
                    <div className="artist-albums__strip">
                        {albums.map(album => (
                            <AlbumCard key={album.key} album={album} />
                        ))}
                    </div>
                </section>
            )}
        </CollectionView>
    );
}
