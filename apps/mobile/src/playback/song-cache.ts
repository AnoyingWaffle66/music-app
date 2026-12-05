import { Directory, File, Paths } from "expo-file-system";
import type { Track } from "@music/shared-types";
import { fileUri, folderPath } from "../library/folder";
import { peerSongBase } from "../peer/peer-session";
import { serverClient } from "../server/session";
import { settings } from "../settings";

/**
 * Songs on the phone. The player plays files only (it can't sign its own
 * requests to the server), so songs in the music folder play from there,
 * and every other song is fetched here first, from the server or (syncing
 * with devices directly) from the device that has it:
 *
 * - `document/songs/`: kept for offline playlists, until no longer wanted;
 * - `cache/songs/`: played or prefetched, the oldest downloads removed above
 *   the cap set in Settings (and by the system when it needs space).
 */

export const CACHE_LIMITS_MB = [256, 512, 1024, 2048, 5120];

const kept = new Directory(Paths.document, "songs");
const cached = new Directory(Paths.cache, "songs");

function ensureDir(dir: Directory): Directory {
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    return dir;
}

/** `<id>.<ext>`, with the extension from the server's file name. */
function fileName(track: Track): string {
    const match = /\.([A-Za-z0-9]{1,5})$/.exec(track.uri);
    const ext = match ? match[1].toLowerCase() : "mp3";
    return `${track.id.replace(/[^A-Za-z0-9_-]/g, "_")}.${ext}`;
}

function keptFile(track: Track): File {
    return new File(kept, fileName(track));
}

function cachedFile(track: Track): File {
    return new File(cached, fileName(track));
}

/** The song's file on the phone, if it has one: in the music folder, kept or cached. */
export function localSong(track: Track): string | null {
    const inFolder = folderPath(track.id);
    if (inFolder) return fileUri(inFolder);
    const keptCopy = keptFile(track);
    if (keptCopy.exists) return keptCopy.uri;
    const cachedCopy = cachedFile(track);
    return cachedCopy.exists ? cachedCopy.uri : null;
}

export function isKept(track: Track): boolean {
    return folderPath(track.id) !== null || keptFile(track).exists;
}

const inFlight = new Map<string, Promise<string>>();

/** Downloads to a `.part` file and moves it into place when complete. */
async function source(track: Track): Promise<{ url: string; headers: Record<string, string> }> {
    if (!settings().server && settings().peer) {
        return { url: `${await peerSongBase()}/${fileName(track)}`, headers: {} };
    }
    const client = await serverClient();
    return { url: client.trackFileUrl(track.id), headers: client.authHeaders() };
}

async function download(track: Track, target: File, onProgress?: (fraction: number) => void): Promise<void> {
    const { url, headers } = await source(track);
    const part = new File(target.parentDirectory, `${target.name}.part`);
    if (part.exists) part.delete();

    try {
        await File.downloadFileAsync(url, part, {
            headers,
            idempotent: true,
            onProgress: onProgress ? ({ bytesWritten, totalBytes }) => totalBytes > 0 && onProgress(bytesWritten / totalBytes) : undefined,
        });
        if (part.size === 0) throw new Error(`Got an empty file for ${track.id}`);
        if (target.exists) target.delete();
        part.moveSync(target);
    } catch (error) {
        if (part.exists) part.delete();
        throw error;
    }
}

/** The song's file, fetching it from the server when the phone has none. */
export function ensureSong(track: Track, onProgress?: (fraction: number) => void): Promise<string> {
    const have = localSong(track);
    if (have) return Promise.resolve(have);

    let pending = inFlight.get(track.id);
    if (!pending) {
        pending = (async () => {
            const target = cachedFile(track);
            ensureDir(cached);
            await download(track, target, onProgress);
            void trimCache();
            return target.uri;
        })().finally(() => inFlight.delete(track.id));
        inFlight.set(track.id, pending);
    }
    return pending;
}

/** Keeps the song on the phone (for an offline playlist). */
export async function keepSong(track: Track, onProgress?: (fraction: number) => void): Promise<void> {
    if (folderPath(track.id)) return; // In the music folder already.
    const target = keptFile(track);
    if (target.exists) return;
    ensureDir(kept);

    const cachedCopy = cachedFile(track);
    if (cachedCopy.exists) {
        cachedCopy.moveSync(target);
        return;
    }
    await download(track, target, onProgress);
}

/** Lets go of kept songs that aren't in `wanted` (they move to the cache). */
export function releaseKeptSongs(wanted: Set<string>): void {
    if (!kept.exists) return;
    ensureDir(cached);

    for (const entry of kept.list()) {
        if (!(entry instanceof File)) continue;
        const id = entry.name.replace(/\.[^.]+$/, "");
        if (wanted.has(id)) continue;
        try {
            const target = new File(cached, entry.name);
            if (target.exists) entry.delete();
            else entry.moveSync(target);
        } catch {
            entry.delete();
        }
    }
    void trimCache();
}

/** Ids of the songs kept for offline playlists. */
export function keptSongIds(): Set<string> {
    if (!kept.exists) return new Set();
    return new Set(
        kept
            .list()
            .filter((entry): entry is File => entry instanceof File && !entry.name.endsWith(".part"))
            .map(entry => entry.name.replace(/\.[^.]+$/, "")),
    );
}

function filesIn(dir: Directory): File[] {
    return dir.exists ? dir.list().filter((entry): entry is File => entry instanceof File) : [];
}

/** Removes the oldest cached songs until the cache fits its cap. */
export async function trimCache(): Promise<void> {
    const limit = settings().cacheLimitMb * 1024 * 1024;
    const files = filesIn(cached).sort((a, b) => (a.modificationTime ?? 0) - (b.modificationTime ?? 0));
    let total = files.reduce((sum, file) => sum + file.size, 0);

    for (const file of files) {
        if (total <= limit) break;
        // Not the song being fetched right now.
        if (file.name.endsWith(".part") || inFlight.has(file.name.replace(/\.[^.]+$/, ""))) continue;
        total -= file.size;
        file.delete();
    }
}

export interface StorageUse {
    keptBytes: number;
    keptFiles: number;
    cachedBytes: number;
    cachedFiles: number;
}

export function storageUse(): StorageUse {
    const keptList = filesIn(kept);
    const cachedList = filesIn(cached);
    return {
        keptBytes: keptList.reduce((sum, file) => sum + file.size, 0),
        keptFiles: keptList.length,
        cachedBytes: cachedList.reduce((sum, file) => sum + file.size, 0),
        cachedFiles: cachedList.length,
    };
}

/** Empties the cache of played songs (kept songs stay). */
export function clearCache(): void {
    for (const file of filesIn(cached)) {
        if (!inFlight.has(file.name.replace(/\.[^.]+$/, ""))) file.delete();
    }
}

/** Removes every song from the phone (after signing out). */
export function removeAllSongs(): void {
    if (kept.exists) kept.delete();
    if (cached.exists) cached.delete();
}
