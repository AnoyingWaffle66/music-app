import { Directory, File, Paths } from "expo-file-system";
import * as Ssh from "../../modules/music-ssh";
import type { Track } from "@music/shared-types";
import { fileUri, folderPath } from "../library/folder";
import { peerSongBase } from "../peer/peer-session";
import { serverClient } from "../server/session";
import { settings } from "../settings";
import { Lane, whileUrgent } from "./priority";

/**
 * Songs on the phone. The player plays files only (it can't sign its own
 * requests to the server), so songs in the music folder play from there,
 * and every other song is fetched here first, from the server or (syncing
 * with devices directly) from the device that has it:
 *
 * - `document/songs/`: kept for offline playlists, until no longer wanted;
 * - `cache/songs/`: played or prefetched, the oldest downloads removed above
 *   the cap set in Settings (and by the system when it needs space).
 *
 * With "Smaller songs" on, the server sends a 128 kbps copy where it can:
 * kept as `<id>~s.<ext>` beside any original, which is preferred.
 *
 * A song someone is waiting for plays while it downloads: the download
 * (native, see SongStreams.kt) serves its partial file to the player from
 * 127.0.0.1, so it starts once the first bytes are in.
 */

export const CACHE_LIMITS_MB = [256, 512, 1024, 2048, 5120];

const kept = new Directory(Paths.document, "songs");
const cached = new Directory(Paths.cache, "songs");

function ensureDir(dir: Directory): Directory {
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    return dir;
}

const filesListeners = new Set<() => void>();

/** Calls `listener` when songs' files moved or were removed: an address from `localSong` may be out of date. */
export function onSongFilesChanged(listener: () => void): () => void {
    filesListeners.add(listener);
    return () => {
        filesListeners.delete(listener);
    };
}

function filesChanged(): void {
    filesListeners.forEach(listener => listener());
}

type Copy = "original" | "small";
const COPIES: Copy[] = ["original", "small"];

/** `<id>.<ext>` (`<id>~s.<ext>` for a smaller copy), with the extension from the server's file name. */
function fileName(track: Track, copy: Copy = "original"): string {
    const match = /\.([A-Za-z0-9]{1,5})$/.exec(track.uri);
    const ext = match ? match[1].toLowerCase() : "mp3";
    return `${track.id.replace(/[^A-Za-z0-9_-]/g, "_")}${copy === "small" ? "~s" : ""}.${ext}`;
}

/** The (file-safe) track id a song file is named after. */
function idOfFile(name: string): string {
    return name.replace(/\.[^.]+$/, "").replace(/~s$/, "");
}

function keptFile(track: Track, copy: Copy = "original"): File {
    return new File(kept, fileName(track, copy));
}

function cachedFile(track: Track, copy: Copy = "original"): File {
    return new File(cached, fileName(track, copy));
}

/** The copy downloads fetch now: smaller ones only from a server that's asked to. */
function wantedCopy(): Copy {
    return settings().songQuality === "small" && settings().server ? "small" : "original";
}

/** The song's file on the phone, if it has one: in the music folder, kept or cached (originals first). */
export function localSong(track: Track): string | null {
    const inFolder = folderPath(track.id);
    if (inFolder) return fileUri(inFolder);
    for (const copy of COPIES) {
        const keptCopy = keptFile(track, copy);
        if (keptCopy.exists) return keptCopy.uri;
    }
    for (const copy of COPIES) {
        const cachedCopy = cachedFile(track, copy);
        if (cachedCopy.exists) return cachedCopy.uri;
    }
    return null;
}

/**
 * Every place the song's file may be, there or not: for measuring the whole
 * library (Settings > Equalizer), which skips the ones that aren't. Made from
 * the names alone, so thousands of songs cost no disk reads here.
 */
export function songFilePlaces(track: Track): string[] {
    const inFolder = folderPath(track.id);
    if (inFolder) return [fileUri(inFolder)];
    const keptDir = kept.uri.endsWith("/") ? kept.uri : `${kept.uri}/`;
    const cachedDir = cached.uri.endsWith("/") ? cached.uri : `${cached.uri}/`;
    return COPIES.flatMap(copy => [keptDir + fileName(track, copy), cachedDir + fileName(track, copy)]);
}

/** The song's file once it's all downloaded, if it's downloading now. */
export function downloadingFile(track: Track): Promise<string> | null {
    return inFlight.get(track.id)?.file ?? null;
}

export function isKept(track: Track): boolean {
    return folderPath(track.id) !== null || COPIES.some(copy => keptFile(track, copy).exists);
}

interface Fetch {
    /** The song's file, once downloaded. */
    file: Promise<string>;
    /** What the player can play: the address it streams from while downloading, else the file. */
    playable: Promise<string>;
}

const inFlight = new Map<string, Fetch>();
/** Songs fetched ahead of time (the next and previous, offline playlists): one at a time, after what's being waited for. */
const background = new Lane(1);

/** Downloads to a `.part` file and moves it into place when complete. */
async function source(track: Track, copy: Copy): Promise<{ url: string; headers: Record<string, string> }> {
    if (!settings().server && settings().peer) {
        return { url: `${await peerSongBase()}/${fileName(track)}`, headers: {} };
    }
    const client = await serverClient();
    return { url: client.trackFileUrl(track.id, copy), headers: client.authHeaders() };
}

async function download(
    track: Track,
    target: File,
    copy: Copy,
    { onProgress, onPlayable }: { onProgress?: (fraction: number) => void; onPlayable?: (uri: string) => void } = {},
): Promise<void> {
    const { url, headers } = await source(track, copy);
    const part = new File(target.parentDirectory, `${target.name}.part`);
    if (part.exists) part.delete();

    // From the server: playable as it arrives.
    if (onPlayable && settings().server) {
        const started = await Ssh.downloadSong(url, headers, part.uri, target.uri);
        if (started.streamUrl) onPlayable(started.streamUrl);
        await Ssh.songDownloaded(started.handle);
        return;
    }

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

/**
 * The song's file, fetching it from the server when the phone has none.
 * `ahead`: fetched before it's wanted, so it waits its turn behind songs
 * someone is waiting for.
 */
export function ensureSong(track: Track, { ahead = false }: { ahead?: boolean } = {}): Promise<string> {
    const have = localSong(track);
    if (have) return Promise.resolve(have);
    if (ahead) return fetchSong(track, true).file;

    // Waited for until it's all here, but playable as soon as it starts.
    // (`whileUrgent` runs the task straight away, so `fetch` is set.)
    let fetch!: Fetch;
    whileUrgent(track.id, () => {
        fetch = fetchSong(track, false);
        return fetch.file;
    }).catch(() => {});
    return fetch.playable;
}

function fetchSong(track: Track, ahead: boolean): Fetch {
    let pending = inFlight.get(track.id);
    if (!pending) {
        let playable: (uri: string) => void = () => {};
        const streaming = new Promise<string>(resolve => (playable = resolve));
        const run = async () => {
            const have = localSong(track);
            if (have) return have;
            const copy = wantedCopy();
            const target = cachedFile(track, copy);
            ensureDir(cached);
            await download(track, target, copy, { onPlayable: playable });
            void trimCache();
            return target.uri;
        };
        const file = (ahead ? background.run(track.id, run) : run()).finally(() => inFlight.delete(track.id));
        // Whichever comes first: the stream, the file, or the failure.
        pending = { file, playable: Promise.race([streaming, file]) };
        // A fetch ahead hands back only `file`, leaving this unawaited:
        // handled here so its failure isn't reported as unhandled. Callers
        // that await it still see the error.
        pending.playable.catch(() => {});
        inFlight.set(track.id, pending);
    }
    return pending;
}

/** Keeps the song on the phone (for an offline playlist). */
export async function keepSong(track: Track, onProgress?: (fraction: number) => void): Promise<void> {
    if (isKept(track)) return; // In the music folder, or kept already.
    ensureDir(kept);

    for (const copy of COPIES) {
        const cachedCopy = cachedFile(track, copy);
        if (cachedCopy.exists) {
            cachedCopy.moveSync(keptFile(track, copy));
            filesChanged();
            return;
        }
    }
    await background.run(track.id, async () => {
        if (isKept(track)) return;
        const copy = wantedCopy();
        await download(track, keptFile(track, copy), copy, { onProgress });
    });
}

/** Lets go of kept songs that aren't in `wanted` (they move to the cache). */
export function releaseKeptSongs(wanted: Set<string>): void {
    if (!kept.exists) return;
    ensureDir(cached);
    let changed = false;

    for (const entry of kept.list()) {
        if (!(entry instanceof File)) continue;
        const id = idOfFile(entry.name);
        if (wanted.has(id)) continue;
        changed = true;
        try {
            const target = new File(cached, entry.name);
            if (target.exists) entry.delete();
            else entry.moveSync(target);
        } catch {
            entry.delete();
        }
    }
    if (changed) filesChanged();
    void trimCache();
}

/** Ids of the songs kept for offline playlists. */
export function keptSongIds(): Set<string> {
    if (!kept.exists) return new Set();
    return new Set(
        kept
            .list()
            .filter((entry): entry is File => entry instanceof File && !entry.name.endsWith(".part"))
            .map(entry => idOfFile(entry.name)),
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
    let changed = false;

    for (const file of files) {
        if (total <= limit) break;
        // Not the song being fetched right now.
        if (file.name.endsWith(".part") || inFlight.has(idOfFile(file.name))) continue;
        total -= file.size;
        file.delete();
        changed = true;
    }
    if (changed) filesChanged();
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
        if (!inFlight.has(idOfFile(file.name))) file.delete();
    }
    filesChanged();
}

/** Removes every song from the phone (after signing out). */
export function removeAllSongs(): void {
    if (kept.exists) kept.delete();
    if (cached.exists) cached.delete();
}
