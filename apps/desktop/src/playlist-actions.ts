import type { PlaybackSource, Playlist } from "@music/shared-types";
import type { ContextMenuItem } from "./components/context-menu/ContextMenu";
import { LIKED_SONGS_SOURCE, playlistSource } from "./playback-sources";
import { createPlaylist, deletePlaylist, renamePlaylist, useCollectionsStore } from "./stores/collections-store";
import { resolveTracks, useLibraryStore } from "./stores/library-store";
import { confirmDialog, navigate, promptDialog, useNavigationStore } from "./stores/ui-store";
import type { LibraryActions } from "./use-player-actions";

type PlayTracks = LibraryActions["playTracks"];

/** Asks for a name, creates the playlist and opens it. */
export async function createPlaylistWithPrompt(): Promise<void> {
    const name = await promptDialog({
        title: "New playlist",
        placeholder: "Playlist name",
        confirmLabel: "Create",
    });

    if (!name) return;

    const playlist = await createPlaylist(name);

    if (playlist) navigate({ name: "playlist", playlistId: playlist.id });
}

export async function renamePlaylistWithPrompt(playlist: Playlist): Promise<void> {
    const name = await promptDialog({
        title: "Rename playlist",
        initialValue: playlist.name,
        confirmLabel: "Save",
    });

    if (name && name !== playlist.name) await renamePlaylist(playlist.id, name);
}

/**
 * Resolves true if the playlist was deleted. Leaves the playlist's page if it
 * is open.
 */
export async function deletePlaylistWithConfirm(playlist: Playlist): Promise<boolean> {
    const confirmed = await confirmDialog({
        title: "Delete playlist?",
        message: `"${playlist.name}" will be permanently deleted. Your music files are not affected.`,
        confirmLabel: "Delete",
        destructive: true,
    });

    if (!confirmed || !(await deletePlaylist(playlist.id))) return false;

    const { page, removePlaylistFromHistory } = useNavigationStore.getState();

    if (page.name === "playlist" && page.playlistId === playlist.id) {
        navigate({ name: "playlists" });
    }

    removePlaylistFromHistory(playlist.id);

    return true;
}

/** Plays the given library track ids from the start, skipping missing ones. */
export function playTrackIds(
    playTracks: PlayTracks,
    trackIds: string[],
    source: PlaybackSource
): void {
    const tracks = resolveTracks(trackIds, useLibraryStore.getState().byId);

    if (tracks.length > 0) playTracks(source, tracks, 0);
}

export function playPlaylist(playTracks: PlayTracks, playlist: Playlist): void {
    playTrackIds(
        playTracks,
        playlist.entries.map(entry => entry.trackId),
        playlistSource(playlist)
    );
}

export function playLikedSongs(playTracks: PlayTracks): void {
    playTrackIds(
        playTracks,
        useCollectionsStore.getState().likedTracks.map(like => like.trackId),
        LIKED_SONGS_SOURCE
    );
}

/** Right-click menu for a playlist (card, sidebar entry). */
export function getPlaylistMenuItems(
    playlist: Playlist,
    playTracks: PlayTracks
): ContextMenuItem[] {
    return [
        {
            label: "Play",
            onSelect: () => playPlaylist(playTracks, playlist),
            disabled: playlist.entries.length === 0,
        },
        { label: "Rename", onSelect: () => void renamePlaylistWithPrompt(playlist) },
        { label: "Delete", onSelect: () => void deletePlaylistWithConfirm(playlist) },
    ];
}

/** Right-click menu for Liked Songs (card, sidebar entry). */
export function getLikedSongsMenuItems(playTracks: PlayTracks): ContextMenuItem[] {
    return [
        {
            label: "Play",
            onSelect: () => playLikedSongs(playTracks),
            disabled: useCollectionsStore.getState().likedTracks.length === 0,
        },
    ];
}

/** Right-click menu for empty space where playlists are listed. */
export function getNewPlaylistMenuItems(): ContextMenuItem[] {
    return [
        {
            label: "New playlist",
            onSelect: () => void createPlaylistWithPrompt(),
            disabled: useCollectionsStore.getState().status !== "ready",
        },
    ];
}
