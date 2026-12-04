import { emptyLibrary } from "@music/library";
import { Directory } from "expo-file-system";
import { create } from "zustand";
import { initialScanProgress, type LibraryData, type ScanProgress, type Track } from "@music/shared-types";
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

export const useLibraryScanProgress = create<{ local: ScanProgress | null; server: ScanProgress | null }>(() => ({
    local: null,
    server: null,
}));

let activeScan = 0;
let serverProgressVersion = 0;

export function setServerScanProgress(progress: ScanProgress | null) {
    serverProgressVersion++;
    useLibraryScanProgress.setState({ server: progress });
}

export async function recoverServerScanProgress(read: () => Promise<{ progress?: ScanProgress | null }>) {
    const version = serverProgressVersion;
    const { progress } = await read();
    if (version === serverProgressVersion) setServerScanProgress(progress ?? null);
}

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

/**
 * Lets the user pick the music folder (Android's folder picker, starting
 * in Music). Returns the path, or null if cancelled or not usable.
 */
export async function pickMusicFolder(): Promise<string | null> {
    if (!(await ensureFolderPermission(true))) return null;

    let picked: Directory;
    try {
        picked = await Directory.pickDirectoryAsync(
            "content://com.android.externalstorage.documents/document/primary%3AMusic",
        );
    } catch {
        return null; // Cancelled.
    }

    const path = treeUriToPath(picked.uri);
    if (!path) return null;
    updateSettings({ musicFolder: path });
    return path;
}

/** Uses the phone's Music folder (the default, like the desktop's). */
export function chooseDefaultMusicFolder(): string {
    const path = Core.defaultMusicFolder();
    updateSettings({ musicFolder: path });
    return path;
}

/**
 * Scans the music folder (unchanged files come from the scanner database,
 * so rescans are quick). Empty when there's no folder or no permission.
 */
export async function scanFolder(): Promise<LibraryData> {
    const folder = settings().musicFolder;
    if (!folder || !(await ensureFolderPermission(false))) {
        useFolder.setState({ paths: new Map() });
        return emptyLibrary;
    }

    const scan = ++activeScan;
    const subscription = Core.onScanProgress(({ scanId, progress }) => {
        if (scanId === scan && scan === activeScan) useLibraryScanProgress.setState({ local: progress });
    });
    useLibraryScanProgress.setState({ local: initialScanProgress });
    try {
        const catalog = await Core.call<LibraryData>("scanMusicFolder", { path: folder, scanId: scan });
        if (scan === activeScan) useFolder.setState({ paths: new Map(catalog.tracks.map(track => [track.id, track.uri])) });
        return catalog;
    } finally {
        subscription.remove();
        if (scan === activeScan) useLibraryScanProgress.setState({ local: null });
    }
}

/** Whether a song's uri is a file in the folder (not a server song). */
export function isFolderTrack(track: Track): boolean {
    return track.uri.startsWith("/");
}
