import type { Track } from "@music/shared-types";
import type { ContextMenuItem } from "./components/context-menu/ContextMenu";
import { setLiked, useCollectionsStore } from "./stores/collections-store";
import { openAddToPlaylist } from "./stores/ui-store";
import { coverMenuItems } from "./track-edit-actions";
import type { LibraryActions } from "./use-player-actions";

export function addToPlaylist(track: Track): void {
    openAddToPlaylist([track.id]);
}

// TODO: wire these up once artist and album pages exist.

export function goToArtist(track: Track): void {
    console.info(`[stub] goToArtist: ${track.artist ?? "unknown artist"}`);
}

export function goToAlbum(track: Track): void {
    console.info(`[stub] goToAlbum: ${track.album ?? "unknown album"}`);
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
            disabled: !track.artist,
        },
        {
            label: "Go to album",
            onSelect: () => goToAlbum(track),
            disabled: !track.album,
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
        ...goToItems(track),
        ...coverMenuItems(track),
    ];
}

/** Menu for the currently playing song (bottom bar and Player page). */
export function getNowPlayingMenuItems(track: Track): ContextMenuItem[] {
    return [addToPlaylistItem(track), ...goToItems(track), ...coverMenuItems(track)];
}
