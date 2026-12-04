import type { Track } from "@music/shared-types";
import type { ContextMenuItem } from "./components/context-menu/ContextMenu";
import { setLiked, useCollectionsStore } from "./stores/collections-store";
import { albumKey, artistKey, primaryArtist } from "@music/library";
import { navigate, notify, openAddToPlaylist } from "./stores/ui-store";
import { isServerTrack, useLibraryStore } from "./stores/library-store";
import { inDownloadedPlaylist, toggleKeepSong, useOfflineStore } from "./server/offline-playlists";
import { coverMenuItems } from "./track-edit-actions";
import type { LibraryActions } from "./use-player-actions";

export function addToPlaylist(track: Track): void {
    openAddToPlaylist([track.id]);
}

/** Opens the page of the song's (first credited) artist. */
export function goToArtist(track: Track): void {
    const name = primaryArtist(track.artist);
    if (name) navigate({ name: "artist", artistKey: artistKey(name) });
}

/** Opens the page of the song's album. */
export function goToAlbum(track: Track): void {
    if (track.album?.trim()) navigate({ name: "album", albumKey: albumKey(track.album) });
}

export function addToPlaylistItem(track: Track): ContextMenuItem {
    return { label: "Add to playlist", onSelect: () => addToPlaylist(track) };
}

/** "Save to" / "Remove from" Liked Songs, depending on the current state. */
export function likeItem(track: Track): ContextMenuItem {
    const liked = useCollectionsStore.getState().likedIds.has(track.id);

    return {
        label: liked ? "Remove from Liked Songs" : "Save to Liked Songs",
        onSelect: () => void setLiked(track.id, !liked),
    };
}

export function goToItems(track: Track): ContextMenuItem[] {
    return [
        {
            label: "Go to artist",
            onSelect: () => goToArtist(track),
            disabled: !primaryArtist(track.artist),
        },
        {
            label: "Go to album",
            onSelect: () => goToAlbum(track),
            disabled: !track.album?.trim(),
        },
    ];
}

/**
 * "Keep on this device" for a server song: it's saved here to play without
 * a connection, like the songs of a downloaded playlist.
 */
export function keepItems(track: Track): ContextMenuItem[] {
    if (useLibraryStore.getState().source !== "server" || !isServerTrack(track)) return [];

    if (useOfflineStore.getState().kept.has(track.id)) {
        return [
            {
                label: "Stop keeping on this device",
                onSelect: () => {
                    toggleKeepSong(track.id);
                    if (inDownloadedPlaylist(track.id)) notify("It stays on this device: a downloaded playlist has it.");
                },
            },
        ];
    }

    return [
        {
            label: "Keep on this device",
            onSelect: () => {
                toggleKeepSong(track.id);
                notify(`“${track.title}” will play without a connection`);
            },
        },
    ];
}

/** The menu entries shared by every song list. */
export function getTrackMenuItems(
    track: Track,
    actions: Pick<LibraryActions, "addToQueue" | "playNext">
): ContextMenuItem[] {
    return [
        { label: "Play next", onSelect: () => actions.playNext(track) },
        { label: "Add to queue", onSelect: () => actions.addToQueue(track) },
        addToPlaylistItem(track),
        likeItem(track),
        ...keepItems(track),
        ...goToItems(track),
        ...coverMenuItems(track),
    ];
}

/** Menu for the currently playing song (bottom bar and Player page). */
export function getNowPlayingMenuItems(track: Track): ContextMenuItem[] {
    return [addToPlaylistItem(track), ...goToItems(track), ...coverMenuItems(track)];
}
