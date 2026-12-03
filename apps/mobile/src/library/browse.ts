import { useMemo } from "react";
import type { Track } from "@music/shared-types";
import { useLibrary } from "./library-store";

/**
 * Albums and artists, grouped from the library on the phone (the server
 * has no album or artist lists of its own).
 */

export interface Album {
    key: string;
    name: string;
    /** The album's artist, "Various artists" when it has several. */
    artist: string;
    year?: number;
    /** In album order (disc, then track number). */
    tracks: Track[];
}

export interface Artist {
    key: string;
    name: string;
    tracks: Track[];
    albums: number;
}

export const VARIOUS_ARTISTS = "Various artists";

/**
 * Everyone credited: "A, B feat. C & D" → A, B, C, D. Commas split (except
 * before "The …", as in "Tyler, The Creator"); "&" only after "feat.", so
 * "Simon & Garfunkel" stays one name.
 */
export function artistNames(artist: string | undefined): string[] {
    if (!artist) return [];
    const [main, ...featured] = artist.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i);
    const names = [
        ...main.split(/,(?!\s*the\s)\s*/i),
        ...featured.flatMap(part => part.split(/\s*(?:,|&)\s*/)),
    ];
    return [...new Set(names.map(name => name.trim()).filter(Boolean))];
}

/** "Daft Punk, Pharrell Williams" → "Daft Punk". */
export function primaryArtist(artist: string | undefined): string | null {
    return artistNames(artist)[0] ?? null;
}

export const albumKey = (album: string) => album.trim().toLowerCase();
export const artistKey = (artist: string) => artist.trim().toLowerCase();

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

function albumOrder(a: Track, b: Track): number {
    return (a.discNumber ?? 1) - (b.discNumber ?? 1) || (a.trackNumber ?? 0) - (b.trackNumber ?? 0) || a.title.localeCompare(b.title);
}

export function groupAlbums(tracks: Track[]): Album[] {
    const groups = new Map<string, Track[]>();
    for (const track of tracks) {
        if (!track.album?.trim()) continue;
        const key = albumKey(track.album);
        const group = groups.get(key);
        if (group) group.push(track);
        else groups.set(key, [track]);
    }

    return [...groups.entries()]
        .map(([key, songs]) => {
            songs.sort(albumOrder);
            const artists = new Set(songs.map(song => primaryArtist(song.artist)).filter(Boolean));
            return {
                key,
                name: songs[0].album!.trim(),
                artist: artists.size === 1 ? [...artists][0]! : artists.size === 0 ? "Unknown artist" : VARIOUS_ARTISTS,
                year: songs.find(song => song.year)?.year,
                tracks: songs,
            };
        })
        .sort(byName);
}

export function groupArtists(tracks: Track[]): Artist[] {
    const groups = new Map<string, { name: string; tracks: Track[] }>();
    for (const track of tracks) {
        for (const name of artistNames(track.artist)) {
            const key = artistKey(name);
            const group = groups.get(key);
            if (group) group.tracks.push(track);
            else groups.set(key, { name, tracks: [track] });
        }
    }

    return [...groups.entries()]
        .map(([key, { name, tracks: songs }]) => ({
            key,
            name,
            tracks: songs,
            albums: new Set(songs.map(song => song.album && albumKey(song.album)).filter(Boolean)).size,
        }))
        .sort(byName);
}

export function useAlbums(): Album[] {
    const tracks = useLibrary(state => state.tracks);
    return useMemo(() => groupAlbums(tracks), [tracks]);
}

export function useArtists(): Artist[] {
    const tracks = useLibrary(state => state.tracks);
    return useMemo(() => groupArtists(tracks), [tracks]);
}

/** The artist's albums (newest first), then their songs sorted by album and title. */
export function useArtist(key: string): { artist: Artist | null; albums: Album[]; songs: Track[] } {
    const artists = useArtists();
    const allAlbums = useAlbums();
    return useMemo(() => {
        const artist = artists.find(candidate => candidate.key === key) ?? null;
        if (!artist) return { artist: null, albums: [], songs: [] };
        const keys = new Set(artist.tracks.map(track => track.album && albumKey(track.album)).filter(Boolean));
        const albums = allAlbums.filter(album => keys.has(album.key)).sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
        const songs = [...artist.tracks].sort(
            (a, b) => (a.album ?? "￿").localeCompare(b.album ?? "￿") || albumOrder(a, b),
        );
        return { artist, albums, songs };
    }, [artists, allAlbums, key]);
}
