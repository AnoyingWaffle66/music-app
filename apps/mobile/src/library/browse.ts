import { useMemo } from "react";
import { resolveAlbums, resolveArtist, resolveArtists } from "@music/library";
import { useLibrary } from "./library-store";

export function useAlbums() {
    const albums = useLibrary(state => state.catalog.albums);
    const tracks = useLibrary(state => state.byId);
    return useMemo(() => resolveAlbums(albums, tracks), [albums, tracks]);
}

export function useArtists() {
    const artists = useLibrary(state => state.catalog.artists);
    const tracks = useLibrary(state => state.byId);
    return useMemo(() => resolveArtists(artists, tracks), [artists, tracks]);
}

export function useAlbum(key: string) {
    return useAlbums().find(album => album.key === key) ?? null;
}

export function useArtist(key: string, kind: "artist" | "album-artist") {
    const entry = useLibrary(state => {
        const artists = kind === "album-artist" ? state.catalog.albumArtists : state.catalog.artists;
        return artists?.find(artist => artist.key === key);
    });
    const tracks = useLibrary(state => state.byId);
    const albums = useAlbums();
    return useMemo(() => resolveArtist(key, entry ? resolveArtists([entry], tracks) : [], albums), [key, entry, tracks, albums]);
}

export type { Album, Artist } from "@music/library";
