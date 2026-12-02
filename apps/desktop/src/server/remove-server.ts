import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import type { LikedTrack, Playlist } from "@music/shared-types";
import { loadSettings, mergeSettings } from "../settings";
import { clearOutbox } from "../user-library/offline-outbox";
import { describeServerError, forgetServer, isConnected, serverClient } from "./server-session";

/**
 * Removing the server from this device. Asked each time:
 *
 * - "copyBack": bring its songs, playlists, likes and deleted songs back to
 *   this device, then remove everything from the server;
 * - "wipe": remove everything from the server without copying it back;
 * - "leave": only this device leaves; the server keeps running for others.
 */
export type RemoveChoice = "copyBack" | "wipe" | "leave";

export type RemovalState =
    | { phase: "idle" }
    | { phase: "working"; step: string; progress: { done: number; total: number } | null }
    | { phase: "error"; message: string };

export const useRemovalStore = create<RemovalState>(() => ({ phase: "idle" }));

const set = useRemovalStore.setState;

function step(text: string, progress: { done: number; total: number } | null = null): void {
    set({ phase: "working", step: text, progress });
}

/** Matches LOCAL_USER_ID's document in src/user-library (version 1). */
interface LocalDocument {
    version: number;
    userId: string;
    playlists: Playlist[];
    likedTracks: LikedTrack[];
}

/** Merges the server's playlists and likes into this device's own store. */
async function copyCollectionsBack(): Promise<void> {
    const { LOCAL_USER_ID } = await import("../user-library/session");
    const collections = await (await serverClient()).collections();

    const raw = await invoke<string | null>("read_user_library", { userId: LOCAL_USER_ID });
    const local: LocalDocument = raw
        ? (JSON.parse(raw) as LocalDocument)
        : { version: 1, userId: LOCAL_USER_ID, playlists: [], likedTracks: [] };

    // The server's version of a playlist wins; ones only here are kept.
    const fromServer = collections.playlists.map(playlist => ({ ...playlist, ownerId: LOCAL_USER_ID }));
    const serverIds = new Set(fromServer.map(p => p.id));
    const liked = new Set(local.likedTracks.map(l => l.trackId));

    const merged: LocalDocument = {
        ...local,
        playlists: [...local.playlists.filter(p => !serverIds.has(p.id)), ...fromServer],
        likedTracks: [...local.likedTracks, ...collections.likes.filter(l => !liked.has(l.trackId))],
    };

    await invoke("write_user_library", { userId: LOCAL_USER_ID, contents: JSON.stringify(merged, null, 2) });
}

/** Keeps the server's deleted songs on this device's list (playlists show them). */
async function copyDeletedSongsBack(folder: string): Promise<void> {
    const songs = await (await serverClient()).deletedSongs();
    const key = "music-deleted-songs";
    const local: { id: string }[] = JSON.parse(localStorage.getItem(key) ?? "[]");
    const known = new Set(local.map(song => song.id));
    const added = songs
        .filter(song => !known.has(song.id))
        .map(({ inTrash: _inTrash, ...song }) => ({ ...song, sourceId: "local", uri: `${folder}/${song.uri}` }));

    localStorage.setItem(key, JSON.stringify([...local, ...added]));
}

/** Downloads every server song into the music folder (made if there's none). */
async function copySongsBack(): Promise<string> {
    let folder = loadSettings().musicFolder;

    if (!folder) {
        folder = await invoke<string>("default_music_folder");
        mergeSettings({ musicFolder: folder });
    }

    const listing = await (await serverClient()).library();
    const files = listing.tracks.map(track => ({ id: track.id, relativePath: track.uri }));

    step("Copying songs to this device…", { done: 0, total: files.length });
    const stop = await listen<{ done: number; total: number }>("copyback:progress", event =>
        step("Copying songs to this device…", event.payload)
    );

    try {
        const summary = await invoke<{ copied: number; skipped: number; failed: number }>("server_copy_back", { folder, files });

        if (summary.failed > 0) {
            throw new Error(`${summary.failed} song(s) couldn't be copied. Nothing was removed from the server; try again.`);
        }
    } finally {
        stop();
    }

    return folder;
}

/**
 * Forgets everything this device kept for the server (its offline copies,
 * queued changes, downloads), then the server itself.
 */
export async function forgetServerData(serverId: string): Promise<void> {
    clearOutbox(serverId);
    localStorage.removeItem(`music-server-collections-${serverId}`);
    localStorage.removeItem(`music-collections-copied-${serverId}`);
    mergeSettings({ downloadedPlaylists: [] });

    const { useOfflineStore } = await import("./offline-playlists");
    useOfflineStore.setState({ downloaded: new Set(), available: null, progress: null });

    await invoke("server_cache_clear_all").catch(() => {});
    await forgetServer();
}

export async function removeServer(choice: RemoveChoice): Promise<boolean> {
    const connection = loadSettings().server;
    if (!connection) return false;

    if (choice !== "leave" && !isConnected()) {
        set({ phase: "error", message: "Connect to the server first: removing it needs the connection." });
        return false;
    }

    try {
        if (choice === "copyBack") {
            const folder = await copySongsBack();
            step("Copying playlists and likes…");
            await copyCollectionsBack();
            await copyDeletedSongsBack(folder);
        }

        if (choice === "leave") {
            step("Leaving the server…");

            if (isConnected()) {
                await (await serverClient()).removeDevice(connection.deviceId).catch(() => {});
                await invoke("ssh_remove", { mode: "leave" });
            }
        } else {
            step("Removing everything from the server…");
            // Other devices forget it instead of waiting for it to come back.
            await (await serverClient()).retire().catch(() => {});
            await invoke("ssh_remove", { mode: "wipe" });
        }

        step("Finishing…");
        await forgetServerData(connection.serverId);
        set({ phase: "idle" });
        return true;
    } catch (error) {
        set({ phase: "error", message: describeServerError(error) });
        return false;
    }
}

export function resetRemoval(): void {
    set({ phase: "idle" });
}
