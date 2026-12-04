import type { AlbumEntry, ArtistEntry, LibraryData, Track } from "@music/shared-types";

export interface Album extends Omit<AlbumEntry, "albumArt"> {
    albumArt?: string;
    tracks: Track[];
}

export interface Artist extends Omit<ArtistEntry, "artwork"> {
    artwork?: string;
    tracks: Track[];
    albums: number;
}

export const emptyLibrary: LibraryData = { tracks: [], albums: [], artists: [], albumArtists: [], years: [] };

function union<T>(first: T[], second: T[]): T[] {
    return [...new Set([...first, ...second])];
}

function mergeOrdered<T>(first: T[], second: T[], key: (item: T) => string | number): T[] {
    const merged: T[] = [];
    let index = 0;
    for (const item of second) {
        const value = key(item);
        while (index < first.length && key(first[index]!) <= value) merged.push(first[index++]!);
        merged.push(item);
    }
    return merged.concat(first.slice(index));
}

function mergeArtists(server: ArtistEntry[], local: ArtistEntry[], serverIds: Set<string>, albums: Map<string, AlbumEntry>) {
    const artists = new Map(server.map(artist => [artist.key, artist]));
    const addedArtists: ArtistEntry[] = [];
    for (const artist of local) {
        const added = artist.trackIds.filter(id => !serverIds.has(id));
        if (!added.length) continue;
        const current = artists.get(artist.key);
        const merged = {
            ...(current ?? artist),
            trackIds: union(current?.trackIds ?? [], added),
            albumKeys: union(current?.albumKeys ?? [], artist.albumKeys.filter(key => albums.has(key))),
        };
        artists.set(artist.key, merged);
        if (!current) addedArtists.push(merged);
    }
    return mergeOrdered(server.map(artist => artists.get(artist.key) ?? artist), addedArtists, artist => artist.name);
}

function albumArtistEntries(catalog: LibraryData): ArtistEntry[] {
    if (catalog.albumArtists) return catalog.albumArtists;

    // Older catalogs identify the album artist only on single-credit albums.
    const artists = new Map(catalog.artists.map(artist => [artist.key, artist]));
    const entries = new Map<string, ArtistEntry>();
    for (const album of catalog.albums) {
        const key = album.artistKey;
        if (!key) continue;
        let entry = entries.get(key);
        if (!entry) {
            const artist = artists.get(key);
            entry = { key, name: artist?.name ?? album.artist, artwork: artist?.artwork, trackIds: [], albumKeys: [] };
            entries.set(key, entry);
        }
        entry.albumKeys.push(album.key);
        for (const id of album.trackIds) entry.trackIds.push(id);
    }
    return [...entries.values()].sort((a, b) => a.name === b.name ? 0 : a.name < b.name ? -1 : 1);
}

/** Combines query results from a paired server and the device's local database. */
export function mergeLibraries(server: LibraryData, local: LibraryData): LibraryData {
    const serverIds = new Set(server.tracks.map(track => track.id));
    const albums = new Map(server.albums.map(album => [album.key, album]));
    const years = new Map(server.years.map(year => [year.year, year]));
    const localTracks = new Map(local.tracks.map(track => [track.id, track]));
    const addedAlbums: AlbumEntry[] = [];
    const addedYears: LibraryData["years"] = [];

    for (const album of local.albums) {
        const added = album.trackIds.filter(id => !serverIds.has(id));
        if (!added.length) continue;
        const current = albums.get(album.key);
        const duration = added.length === album.trackIds.length
            ? album.duration
            : added.reduce((total, id) => total + (localTracks.get(id)?.duration ?? 0), 0);
        const merged = {
            ...(current ?? album),
            duration: current?.duration == null && duration == null ? null : (current?.duration ?? 0) + (duration ?? 0),
            trackIds: union(current?.trackIds ?? [], added),
        };
        albums.set(album.key, merged);
        if (!current) addedAlbums.push(merged);
    }
    for (const year of local.years) {
        const added = year.trackIds.filter(id => !serverIds.has(id));
        if (!added.length) continue;
        const current = years.get(year.year);
        const merged = { year: year.year, trackIds: union(current?.trackIds ?? [], added) };
        years.set(year.year, merged);
        if (!current) addedYears.push(merged);
    }
    const tracks = mergeOrdered(server.tracks, local.tracks.filter(track => !serverIds.has(track.id)), track => track.title.toLowerCase());
    const tracksById = new Map(tracks.map(track => [track.id, track]));
    // Older catalogs included tracks based on either kind of credit.
    const artists = mergeArtists(server.artists, local.artists, serverIds, albums).flatMap(artist => {
        const trackIds: string[] = [];
        const albumKeys = new Set<string>();
        for (const id of artist.trackIds) {
            const track = tracksById.get(id);
            if (!track?.artistKeys?.includes(artist.key)) continue;
            trackIds.push(id);
            if (track.albumKey) albumKeys.add(track.albumKey);
        }
        return trackIds.length ? [{ ...artist, trackIds, albumKeys: artist.albumKeys.filter(key => albumKeys.has(key)) }] : [];
    });
    return {
        tracks,
        albums: mergeOrdered(server.albums.map(album => albums.get(album.key) ?? album), addedAlbums, album => album.name),
        artists,
        albumArtists: mergeArtists(albumArtistEntries(server), albumArtistEntries(local), serverIds, albums),
        years: mergeOrdered(server.years.map(year => years.get(year.year) ?? year), addedYears, year => year.year),
    };
}

export function resolveAlbums(entries: AlbumEntry[], tracks: Map<string, Track>): Album[] {
    return entries.flatMap(entry => {
        const songs = entry.trackIds.flatMap(id => tracks.get(id) ?? []);
        return songs.length ? [{ ...entry, albumArt: entry.albumArt ?? undefined, tracks: songs }] : [];
    });
}

export function resolveArtists(entries: ArtistEntry[], tracks: Map<string, Track>): Artist[] {
    return entries.flatMap(entry => {
        const songs = entry.trackIds.flatMap(id => tracks.get(id) ?? []);
        return songs.length ? [{ ...entry, artwork: entry.artwork ?? undefined, tracks: songs, albums: entry.albumKeys.length }] : [];
    });
}

export function resolveArtist(key: string, artists: Artist[], albums: Album[]) {
    const artist = artists.find(artist => artist.key === key) ?? null;
    const byKey = new Map(albums.map(album => [album.key, album]));
    return {
        artist,
        albums: artist?.albumKeys.flatMap(key => byKey.get(key) ?? []) ?? [],
        songs: artist?.tracks ?? [],
    };
}
