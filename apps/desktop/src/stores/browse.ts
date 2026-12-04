import { useMemo } from "react";
import { resolveAlbums, resolveArtist, resolveArtists } from "@music/library";
import type { ArtistEntry } from "@music/shared-types";
import { useLibraryStore } from "./library-store";

export type ArtistKind = "artist" | "album-artist";
const noArtists: ArtistEntry[] = [];

export function useAlbums() {
    const albums = useLibraryStore(state => state.catalog.albums);
    const tracks = useLibraryStore(state => state.byId);
    return useMemo(() => resolveAlbums(albums, tracks), [albums, tracks]);
}

export function useArtists(kind: ArtistKind) {
    const artists = useLibraryStore(state =>
        kind === "album-artist" ? state.catalog.albumArtists ?? noArtists : state.catalog.artists
    );
    const tracks = useLibraryStore(state => state.byId);
    return useMemo(() => resolveArtists(artists, tracks), [artists, tracks]);
}

export function useAlbum(key: string) {
    return useAlbums().find(album => album.key === key) ?? null;
}

export function useArtist(key: string, kind: ArtistKind) {
    const artists = useArtists(kind);
    const albums = useAlbums();
    return useMemo(() => resolveArtist(key, artists, albums), [artists, albums, key]);
}
