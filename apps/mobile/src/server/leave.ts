import { File, Paths } from "expo-file-system";
import { create } from "zustand";
import type { Track } from "@music/shared-types";
import { clearOutbox, copyCollectionsBack, forgetCollectionsCopied } from "@music/sync";
import * as Core from "../../modules/music-core";
import { LOCAL_USER_ID, switchCollections, userLibraryFile } from "../library/collections-store";
import { forgetDeletedSongs, type DeletedSong } from "../library/deleted-songs";
import { ensureFolderPermission, ensureFolderWritable, fileUri, folderPath, chooseDefaultMusicFolder, safeRelativePath, unwritableFolderError } from "../library/folder";
import { forgetLibrary, refreshLibrary } from "../library/library-store";
import { player } from "../playback/controller";
import { localSong, removeAllSongs } from "../playback/song-cache";
import { readJson, storage, writeJson } from "../platform/storage";
import { settings, updateSettings } from "../settings";
import { forgetImports } from "../spotify/import-store";
import { useDevices } from "./devices";
import { events } from "./events";
import { useHistory } from "./history";
import { describeServerError, serverClient, signOut, useSession } from "./session";

/**
 * The phone leaving its server, after which it plays its own music folder
 * again (as the desktop does when it removes one). Asked each time:
 *
 * - "copyBack": first bring the server's playlists, likes and deleted songs
 *   into the phone's own, and save the songs the phone has (downloaded or
 *   recently played) into the music folder;
 * - "leave": the phone's own playlists and likes from before it joined
 *   come back as they were.
 *
 * Either way the server keeps running for other devices: removing it is
 * done from the desktop app.
 */
export type LeaveChoice = "copyBack" | "leave";

export type LeavingState =
    | { phase: "idle" }
    | { phase: "working"; step: string; progress: { done: number; total: number } | null }
    | { phase: "error"; message: string };

export const useLeaving = create<LeavingState>(() => ({ phase: "idle" }));

const set = useLeaving.setState;

function step(text: string, progress: { done: number; total: number } | null = null): void {
    set({ phase: "working", step: text, progress });
}

/** Saves the server songs the phone has into the music folder, in the server's layout. */
async function copySongsBack(tracks: Track[]): Promise<void> {
    let folder = settings().musicFolder;
    if (!(await ensureFolderPermission(true))) throw new Error("The app needs to see your music to save songs to it.");
    folder ??= chooseDefaultMusicFolder();
    if (!(await ensureFolderWritable(folder))) throw unwritableFolderError(folder);

    const onPhone = tracks.filter(track => !folderPath(track.id) && localSong(track));
    const copied: string[] = [];

    for (const [index, track] of onPhone.entries()) {
        step("Saving songs to this phone…", { done: index, total: onPhone.length });
        // The server names where it goes; it must stay inside the folder.
        const relative = safeRelativePath(track.uri);
        if (!relative) continue;
        const target = `${folder}/${relative}`;
        const file = new File(fileUri(target));
        if (file.exists) continue;
        const parent = file.parentDirectory;
        if (!parent.exists) parent.create({ intermediates: true, idempotent: true });
        new File(localSong(track)!).copy(file);
        copied.push(target);
    }

    // So other apps (and Android's trash) see them.
    if (copied.length > 0) await Core.scanFiles(copied);
}

/** Keeps the server's deleted songs on the phone's own list (playlists show them). */
async function copyDeletedSongsBack(): Promise<void> {
    const folder = settings().musicFolder ?? Core.defaultMusicFolder();
    const songs = await (await serverClient()).deletedSongs();
    const key = "music-deleted-songs";
    const local = readJson<DeletedSong[]>(key, []);
    const known = new Set(local.map(song => song.id));
    const added = songs
        .filter(song => !known.has(song.id) && safeRelativePath(song.uri) !== null)
        .map(song => ({ ...song, sourceId: "local", uri: `${folder}/${safeRelativePath(song.uri)}`, inTrash: false }));

    writeJson(key, [...local, ...added]);
}

/**
 * Forgets everything the phone kept for the server (its saved copies,
 * queued changes, downloaded songs), then the server itself, and goes back
 * to the phone's own music.
 */
export async function forgetServerData(serverId: string): Promise<void> {
    events.stop();
    player.reset();
    await signOut();

    clearOutbox(serverId);
    storage.removeItem(`music-server-collections-${serverId}`);
    forgetCollectionsCopied(serverId);
    try {
        const saved = new File(Paths.document, `library-${serverId.replace(/[^A-Za-z0-9-]/g, "_")}.json`);
        if (saved.exists) saved.delete();
    } catch {
        // Left behind; it's only read for this server.
    }
    removeAllSongs();
    updateSettings({ downloadedPlaylists: [], keptSongs: [] });

    forgetImports();
    forgetDeletedSongs();
    useDevices.setState({ devices: [], error: null });
    useHistory.setState({ plays: [], status: "idle", error: null });

    switchCollections();
    forgetLibrary();
    await refreshLibrary();
}

export async function leaveServer(choice: LeaveChoice): Promise<boolean> {
    const connection = settings().server;
    if (!connection) return false;

    if (choice === "copyBack" && useSession.getState().status.kind !== "online") {
        set({ phase: "error", message: "Connect to the server first: copying back needs the connection." });
        return false;
    }

    try {
        if (choice === "copyBack") {
            const { tracks } = await (await serverClient()).library();
            await copySongsBack(tracks);
            step("Copying playlists and likes…");
            await copyCollectionsBack(await serverClient(), userLibraryFile, LOCAL_USER_ID);
            await copyDeletedSongsBack();
        }

        step("Leaving the server…");
        await forgetServerData(connection.serverId);
        set({ phase: "idle" });
        return true;
    } catch (error) {
        set({ phase: "error", message: describeServerError(error) });
        return false;
    }
}

export function resetLeaving(): void {
    set({ phase: "idle" });
}
