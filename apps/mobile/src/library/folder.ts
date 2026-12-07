import { Alert } from "react-native";
import { Directory } from "expo-file-system";
import { create } from "zustand";
import type { Track } from "@music/shared-types";
import * as Core from "../../modules/music-core";
import { settings, updateSettings } from "../settings";

/**
 * The phone's own music folder, as on the desktop: scanned by music-core,
 * whose song ids come from the audio itself, so a song has the same id
 * here, on the desktop and on a server.
 *
 * Without a server it's the whole library. With one, its songs that the
 * server lacks are listed too (and uploaded when the server is reached),
 * and songs on both play from the folder.
 */

interface FolderState {
    /** Song id → absolute path, from the last scan. */
    paths: Map<string, string>;
    /** Whether the app may read the folder ("Music and audio" permission). */
    permission: "unknown" | "granted" | "denied";
}

export const useFolder = create<FolderState>(() => ({
    paths: new Map(),
    permission: "unknown",
}));

/** The folder's file for a song, or null when it isn't in the folder. */
export function folderPath(trackId: string): string | null {
    return useFolder.getState().paths.get(trackId) ?? null;
}

/** `file://` uri for a path, with the characters a uri can't hold escaped. */
export function fileUri(path: string): string {
    return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** `path` relative to `folder`, with `/` (for uploads, which keep the layout). */
export function relativeTo(folder: string, path: string): string {
    const prefix = folder.replace(/\/+$/, "");
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    return rest.replace(/^\/+/, "");
}

/**
 * `path` (from the server, e.g. `Artist/Album/Song.m4a`) as a relative path
 * that stays inside the folder it's joined to, with `/`; null for anything
 * that could leave it (`..`, absolute paths) or names no file.
 */
export function safeRelativePath(path: string): string | null {
    const parts = path.replace(/\\/g, "/").split("/");
    if (parts.length === 0 || parts[0] === "" || parts.some(part => part === "" || part === "." || part === ".." || part.includes("\0"))) {
        return null;
    }
    return parts.join("/");
}

/**
 * A folder picked with Android's picker, as a path: its tree uri names a
 * volume ("primary" is the phone's own storage, others an SD card's id)
 * and a folder on it. Null for folders that aren't on a storage volume.
 */
export function treeUriToPath(uri: string): string | null {
    const match = /\/tree\/([^/]+)/.exec(uri);
    if (!match) return null;
    const [volume, ...rest] = decodeURIComponent(match[1]).split(":");
    const relative = rest.join(":").replace(/^\/+|\/+$/g, "");
    if (!volume) return null;
    const root = volume === "primary" ? "/storage/emulated/0" : `/storage/${volume}`;
    return relative ? `${root}/${relative}` : root;
}

/** Asks for "Music and audio" if it hasn't been given. Returns whether it has. */
export async function ensureFolderPermission(ask: boolean): Promise<boolean> {
    let answer = await Core.getAudioPermission();
    if (!answer.granted && ask && answer.canAskAgain) answer = await Core.requestAudioPermission();
    useFolder.setState({ permission: answer.granted ? "granted" : "denied" });
    return answer.granted;
}

/** Folders a song was saved into this session, so they aren't tested again. */
const writable = new Set<string>();
/** The question in progress, so a batch of downloads asks once. */
let asking: Promise<boolean> | null = null;

/**
 * Whether songs can be saved into `folder`. Android 11+ lets apps save
 * by path only in its standard folders (Music, Download…); for any other
 * folder this asks for "All files access" (with `ask`).
 */
export async function ensureFolderWritable(folder: string, ask = true): Promise<boolean> {
    if (writable.has(folder)) return true;
    if (await Core.canWriteFolder(folder)) {
        writable.add(folder);
        return true;
    }
    if (!ask || Core.hasAllFilesAccess()) return false;

    asking ??= askForAllFilesAccess(folder).finally(() => {
        asking = null;
    });
    if (!(await asking) || !(await Core.canWriteFolder(folder))) return false;
    writable.add(folder);
    return true;
}

async function askForAllFilesAccess(folder: string): Promise<boolean> {
    const proceed = await new Promise<boolean>(resolve =>
        Alert.alert(
            "Allow saving to this folder?",
            `Android only lets apps save songs in Music or Download. To save them in ${folder}, turn on “All files access” for the app on the next screen.`,
            [
                { text: "Not now", style: "cancel", onPress: () => resolve(false) },
                { text: "Continue", onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
        ),
    );
    return proceed && (await Core.requestAllFilesAccess());
}

/** The error for a folder songs can't be saved into. */
export function unwritableFolderError(folder: string): Error {
    return new Error(`Can't save songs in ${folder}: allow “All files access” for the app, or choose a folder in Music`);
}

/**
 * Lets the user pick the music folder (Android's folder picker, starting
 * in Music). Returns the path, or null if cancelled or not usable.
 */
export async function pickMusicFolder(): Promise<string | null> {
    const path = await pickFolderPath();
    if (!path) return null;
    updateSettings({ musicFolder: path, musicFolderConfirmed: false });
    // Reading needs only "Music and audio"; ask now for saving too, rather
    // than at the first download. Picking it is the user's confirmation.
    if (await ensureFolderWritable(path)) updateSettings({ musicFolderConfirmed: true });
    return path;
}

/** Android's folder picker, starting in Music: the path, or null if cancelled or not usable. */
async function pickFolderPath(): Promise<string | null> {
    if (!(await ensureFolderPermission(true))) return null;

    let picked: Directory;
    try {
        picked = await Directory.pickDirectoryAsync(
            "content://com.android.externalstorage.documents/document/primary%3AMusic",
        );
    } catch {
        return null; // Cancelled.
    }

    return treeUriToPath(picked.uri);
}

/** Uses the phone's Music folder (the default, like the desktop's); `confirmed` when the user chose it. */
export function chooseDefaultMusicFolder(confirmed = false): string {
    const path = Core.defaultMusicFolder();
    updateSettings({ musicFolder: path, musicFolderConfirmed: confirmed });
    return path;
}

/** The question in progress, so downloads started together ask once. */
let confirming: Promise<string> | null = null;

/**
 * The folder the phone's own downloads, imports and copies save into.
 * The first time (and again only after a reinstall or cleared app data,
 * which clear the settings) the user confirms it or chooses another, then
 * the app asks for the permissions it lacks. After that this asks nothing,
 * unless a permission was taken away since. Throws, with the reason, when
 * the user cancels or doesn't allow saving there.
 */
export function confirmMusicFolder(): Promise<string> {
    confirming ??= confirmFolder().finally(() => {
        confirming = null;
    });
    return confirming;
}

async function confirmFolder(): Promise<string> {
    const { musicFolder, musicFolderConfirmed } = settings();
    const folder = musicFolder && musicFolderConfirmed ? musicFolder : await askForFolder(musicFolder ?? Core.defaultMusicFolder());
    if (!folder) throw new Error("No folder was chosen for your songs, so nothing was saved.");

    if (!(await ensureFolderPermission(true))) {
        updateSettings({ musicFolderConfirmed: false });
        throw new Error("The app needs “Music and audio” to save songs: allow it when asked, or in Android’s settings.");
    }
    if (!(await ensureFolderWritable(folder))) {
        updateSettings({ musicFolderConfirmed: false });
        throw unwritableFolderError(folder);
    }

    updateSettings({ musicFolder: folder, musicFolderConfirmed: true });
    return folder;
}

/** "Save songs in <folder>?", with Choose… to pick another. The folder, or null if cancelled. */
async function askForFolder(suggested: string): Promise<string | null> {
    let folder = suggested;
    for (;;) {
        const answer = await new Promise<"use" | "choose" | "cancel">(resolve =>
            Alert.alert(
                "Where should your songs go?",
                `Songs you download or import are saved in:\n\n${folder}\n\nThe app also looks there for songs you already have.`,
                [
                    { text: "Choose…", onPress: () => resolve("choose") },
                    { text: "Cancel", style: "cancel", onPress: () => resolve("cancel") },
                    { text: "Use this folder", onPress: () => resolve("use") },
                ],
                { cancelable: true, onDismiss: () => resolve("cancel") },
            ),
        );
        if (answer === "use") return folder;
        if (answer === "cancel") return null;
        // A picked folder is shown again to confirm; cancelling the picker keeps the last one.
        folder = (await pickFolderPath()) ?? folder;
    }
}

/**
 * Scans the music folder (unchanged files come from music-core's index,
 * so rescans are quick). Empty when there's no folder or no permission.
 */
export async function scanFolder(): Promise<Track[]> {
    const folder = settings().musicFolder;
    if (!folder || !(await ensureFolderPermission(false))) {
        useFolder.setState({ paths: new Map() });
        return [];
    }

    const tracks = await Core.call<Track[]>("scanMusicFolder", { path: folder });
    useFolder.setState({ paths: new Map(tracks.map(track => [track.id, track.uri])) });
    return tracks;
}

/** Whether a song's uri is a file in the folder (not a server song). */
export function isFolderTrack(track: Track): boolean {
    return track.uri.startsWith("/");
}
