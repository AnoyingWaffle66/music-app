import { create } from "zustand";
import type { LikedTrack, OnlineTrack, SpotifyPlaylist, SpotifyTrack, Track } from "@music/shared-types";
import { appendToPlaylist, createPlaylist, likeTracks, movePlaylistEntry, useCollections } from "../library/collections-store";
import { confirmMusicFolder } from "../library/folder";
import { scanFolderNow, useLibrary } from "../library/library-store";
import { localDownloadsPaused, onLocalResume } from "../online/download-pause";
import { onDownloadDone, startDownload, useDownloads } from "../online/download-store";
import { findInLibrary, findMatchInLibrary } from "../online/library-match";
import { describeOnlineError } from "../online/online-search";
import { readJson, writeJson } from "../platform/storage";
import { describeServerError, serverClient } from "../server/session";
import { settings } from "../settings";
import { notify } from "../ui/toast-store";
import { onlineMatch, spotifyOnServer, spotifyTracks } from "./spotify-api";

/**
 * Spotify imports, as on the desktop (apps/desktop/src/spotify/import-store.ts):
 * which songs still need to be found and downloaded, and where each goes
 * once it's in the library.
 *
 * - Without a server the phone runs them: songs already in the library are
 *   added to playlists / liked at once; the rest are matched online one at
 *   a time and downloaded into the music folder, then put in their
 *   playlists (at their Spotify position) and liked.
 * - With one, the server runs them; this is a mirror of its queue, kept
 *   current by `spotifyImport` events, and the user's choices go back.
 */

export type ImportTarget = { kind: "liked"; likedAt: string } | { kind: "playlist"; playlistId: string; position: number };

export type ImportStatus = "pending" | "matching" | "downloading" | "unmatched" | "cancelled" | "done";

export interface ImportItem {
    spotify: SpotifyTrack;
    status: ImportStatus;
    online: OnlineTrack | null;
    error: string | null;
    /** The phone's own imports only. */
    targets?: ImportTarget[];
}

interface ImportState {
    /** By Spotify track id. */
    items: Record<string, ImportItem>;
    /** Spotify playlist id → playlist id, so re-imports update it. */
    playlistLinks: Record<string, string>;
    /** Playlist id → track id → Spotify position, for ordering late arrivals. */
    positions: Record<string, Record<string, number>>;
    /** The playlist being read from Spotify right now. */
    fetching: string | null;
    loaded: boolean;
    source: "local" | "server";
}

const STORAGE_KEY = "music-player-spotify-import";

interface Persisted {
    version: 1;
    items: ImportItem[];
    playlistLinks: Record<string, string>;
    positions: Record<string, Record<string, number>>;
}

function restore(): Pick<ImportState, "items" | "playlistLinks" | "positions"> {
    const parsed = readJson<Persisted | null>(STORAGE_KEY, null);
    if (parsed?.version !== 1 || !Array.isArray(parsed.items)) return { items: {}, playlistLinks: {}, positions: {} };

    const items: Record<string, ImportItem> = {};
    for (const item of parsed.items) {
        if (!item?.spotify?.spotifyId || item.status === "done") continue;
        // Matching and downloads don't survive a restart; start them again.
        const status = item.status === "matching" || item.status === "downloading" ? "pending" : item.status;
        items[item.spotify.spotifyId] = { ...item, status };
    }
    return { items, playlistLinks: parsed.playlistLinks ?? {}, positions: parsed.positions ?? {} };
}

function currentSource(): "local" | "server" {
    return spotifyOnServer() ? "server" : "local";
}

export const useImports = create<ImportState>(() => ({
    ...(currentSource() === "local" ? restore() : { items: {}, playlistLinks: {}, positions: {} }),
    fetching: null,
    loaded: currentSource() === "local",
    source: currentSource(),
}));

const set = useImports.setState;
const get = useImports.getState;

useImports.subscribe((state, previous) => {
    // The server's queue lives on the server.
    if (state.source === "server" || previous.source === "server") return;
    if (state.items === previous.items && state.playlistLinks === previous.playlistLinks && state.positions === previous.positions) {
        return;
    }
    const persisted: Persisted = {
        version: 1,
        items: Object.values(state.items).filter(item => item.status !== "done"),
        playlistLinks: state.playlistLinks,
        positions: state.positions,
    };
    writeJson(STORAGE_KEY, persisted);
});

function updateItem(spotifyId: string, changes: Partial<ImportItem>): void {
    set(state => {
        const item = state.items[spotifyId];
        return item ? { items: { ...state.items, [spotifyId]: { ...item, ...changes } } } : {};
    });
}

// ---------- The server's queue ----------

/** Shows the server's queue, or the phone's own. */
export async function loadImports(): Promise<void> {
    const source = currentSource();
    if (source === "local") {
        if (get().source !== "local") set({ ...restore(), fetching: null, loaded: true, source });
        return;
    }
    if (get().source !== "server") set({ items: {}, fetching: null, loaded: false, source });
    try {
        const state = await (await serverClient()).importState();
        const items: Record<string, ImportItem> = {};
        for (const raw of state.items as ImportItem[]) items[raw.spotify.spotifyId] = raw;
        if (get().source === "server") set({ items, fetching: state.fetching, loaded: true });
    } catch {
        // Offline: keep what's shown.
    }
}

/** A `spotifyImport` event from the server. */
export function applyImportEvent(payload: { item?: ImportItem; removed?: string[]; fetching?: string | null }): void {
    if (get().source !== "server") return;
    if (payload.item) {
        const item = payload.item;
        set(state => ({ items: { ...state.items, [item.spotify.spotifyId]: item } }));
    }
    if (payload.removed) {
        const removed = new Set(payload.removed);
        set(state => ({ items: Object.fromEntries(Object.entries(state.items).filter(([id]) => !removed.has(id))) }));
    }
    if ("fetching" in payload) set({ fetching: payload.fetching ?? null });
}

async function onServer(what: string, action: (client: Awaited<ReturnType<typeof serverClient>>) => Promise<unknown>): Promise<void> {
    try {
        await action(await serverClient());
    } catch (error) {
        notify(`Couldn't ${what}: ${describeServerError(error)}`);
    }
}

// ---------- Matching against the library ----------

const VARIANT_WORDS = /\b(live|demo|remix|acoustic|instrumental|karaoke|cover|sped up|slowed)\b/i;

/** Mirrors `core_title` in musicbrainz.rs: "Song - Remastered 2011" → "Song". */
export function coreTitle(title: string): string {
    let core = title;
    const dash = core.indexOf(" - ");
    if (dash > 0 && !VARIANT_WORDS.test(core.slice(dash + 3))) core = core.slice(0, dash);
    core = core.replace(/[([]([^)\]]*)[)\]]/g, (whole, inner: string) =>
        /feat|ft\.|with |remaster|explicit/i.test(inner) ? " " : whole,
    );
    return core.replace(/\s+/g, " ").trim() || title.trim();
}

function findSpotifyTrackInLibrary(track: SpotifyTrack, tracks: Track[]): Track | null {
    const input = {
        recordingId: null,
        isrc: track.isrc,
        title: track.title,
        artist: track.artists[0] ?? "",
        lengthMs: track.durationMs || null,
    };
    return findMatchInLibrary(input, tracks) ?? findMatchInLibrary({ ...input, title: coreTitle(track.title) }, tracks);
}

// ---------- Placing songs ----------

// Playlist writes one at a time, so arrivals at once see each other.
let placing: Promise<unknown> = Promise.resolve();

function serially<T>(task: () => Promise<T>): Promise<T> {
    const run = placing.then(task);
    placing = run.catch(() => undefined);
    return run;
}

function rememberPositions(playlistId: string, positions: Record<string, number>): void {
    set(state => ({ positions: { ...state.positions, [playlistId]: { ...state.positions[playlistId], ...positions } } }));
}

/** Adds `trackId` to a playlist and moves it to where Spotify has it. */
async function placeInPlaylist(playlistId: string, trackId: string, position: number): Promise<void> {
    rememberPositions(playlistId, { [trackId]: position });
    const playlist = await appendToPlaylist(playlistId, [trackId]);
    if (!playlist) return;

    const positions = get().positions[playlistId] ?? {};
    const entry = [...playlist.entries].reverse().find(e => e.trackId === trackId);
    if (!entry) return;

    // Before the first entry that comes later on Spotify; songs the user
    // added themselves (no position) stay where they are.
    const others = playlist.entries.filter(e => e !== entry);
    const later = others.findIndex(e => (positions[e.trackId] ?? -1) > position);
    const index = later === -1 ? others.length : later;
    if (playlist.entries.indexOf(entry) !== index) await movePlaylistEntry(playlistId, entry.entryId, index);
}

function applyTargets(item: ImportItem, track: Track): Promise<void> {
    return serially(async () => {
        const likes: LikedTrack[] = [];
        for (const target of item.targets ?? []) {
            if (target.kind === "liked") likes.push({ trackId: track.id, likedAt: target.likedAt });
            else await placeInPlaylist(target.playlistId, track.id, target.position);
        }
        if (likes.length > 0) await likeTracks(likes);
    });
}

// ---------- Starting an import ----------

export interface ImportSelection {
    liked: boolean;
    playlists: SpotifyPlaylist[];
}

export interface ImportSummary {
    inLibrary: number;
    queued: number;
}

function uniquePlaylistName(name: string): string {
    const taken = new Set(useCollections.getState().playlists.map(p => p.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    for (let n = 1; ; n++) {
        const candidate = n === 1 ? `${name} (Spotify)` : `${name} (Spotify ${n})`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
    }
}

/** The playlist for a Spotify playlist: the one made last time, or a new one. */
async function localPlaylistFor(playlist: SpotifyPlaylist): Promise<string | null> {
    const linked = get().playlistLinks[playlist.id];
    if (linked && useCollections.getState().playlists.some(p => p.id === linked)) return linked;
    const created = await createPlaylist(uniquePlaylistName(playlist.name));
    if (!created) return null;
    set(state => ({ playlistLinks: { ...state.playlistLinks, [playlist.id]: created.id } }));
    return created.id;
}

/** Queues a missing song, merging targets when it's already queued. */
function queue(track: SpotifyTrack, target: ImportTarget, added: Record<string, ImportItem>): void {
    const existing = added[track.spotifyId] ?? get().items[track.spotifyId];
    const restart = !existing || existing.status === "done";
    const base: ImportItem = restart ? { spotify: track, status: "pending", online: null, error: null, targets: [] } : existing;
    const targets = base.targets ?? [];
    const duplicate = targets.some(t =>
        t.kind === "liked" ? target.kind === "liked" : target.kind === "playlist" && t.playlistId === target.playlistId,
    );
    added[track.spotifyId] = duplicate ? base : { ...base, targets: [...targets, target] };
}

/**
 * Reads the selection from Spotify, fills playlists and likes with songs
 * already in the library, and queues the rest to be found and downloaded.
 */
export async function importFromSpotify(selection: ImportSelection): Promise<ImportSummary> {
    if (spotifyOnServer()) {
        const summary = await (await serverClient()).startImport({ liked: selection.liked, playlists: selection.playlists });
        void loadImports();
        return summary;
    }

    // Songs go to the folder the user confirmed, and the songs already in
    // it must be known first, or they'd all be downloaded again.
    await confirmMusicFolder();
    await scanFolderNow();

    const library = useLibrary.getState().tracks;
    const added: Record<string, ImportItem> = {};
    let inLibrary = 0;

    try {
        for (const playlist of selection.playlists) {
            set({ fetching: playlist.name });
            const tracks = await spotifyTracks({ kind: "playlist", id: playlist.id });
            const playlistId = await localPlaylistFor(playlist);
            if (!playlistId) continue;

            const localIds: string[] = [];
            const positions: Record<string, number> = {};
            tracks.forEach((track, position) => {
                const local = findSpotifyTrackInLibrary(track, library);
                if (local) {
                    localIds.push(local.id);
                    positions[local.id] ??= position;
                } else {
                    queue(track, { kind: "playlist", playlistId, position }, added);
                }
            });

            rememberPositions(playlistId, positions);
            if (localIds.length > 0) await serially(() => appendToPlaylist(playlistId, localIds));
            inLibrary += localIds.length;
        }

        if (selection.liked) {
            set({ fetching: "Liked Songs" });
            const tracks = await spotifyTracks({ kind: "liked" });
            const now = Date.now();
            const likes: LikedTrack[] = [];
            tracks.forEach((track, index) => {
                // Spotify lists the newest first; keep that order without dates.
                const likedAt = track.addedAt ?? new Date(now - index * 1000).toISOString();
                const local = findSpotifyTrackInLibrary(track, library);
                if (local) likes.push({ trackId: local.id, likedAt });
                else queue(track, { kind: "liked", likedAt }, added);
            });
            if (likes.length > 0) await serially(() => likeTracks(likes));
            inLibrary += likes.length;
        }
    } finally {
        set(state => ({ fetching: null, items: { ...state.items, ...added } }));
    }

    void processQueue();
    return { inLibrary, queued: Object.keys(added).length };
}

// ---------- Matching and downloading (the phone's own) ----------

let processing = false;
/** Bumped by cancelAll, so a running loop stops. */
let generation = 0;

async function processQueue(): Promise<void> {
    if (processing) return;
    processing = true;
    const myGeneration = generation;
    // Without a confirmed folder the songs wait (asked once per run, not per song).
    let refused = false;
    try {
        if (generation === myGeneration && get().source === "local" && !localDownloadsPaused() && Object.values(get().items).some(i => i.status === "pending")) {
            try {
                const before = settings().musicFolder;
                const folder = await confirmMusicFolder();
                if (folder !== before) await scanFolderNow();
            } catch (error) {
                refused = true;
                notify(`Spotify import paused: ${error instanceof Error ? error.message : String(error)}`);
                return;
            }
        }
        for (;;) {
            if (generation !== myGeneration || get().source === "server") return;
            // Paused downloads pause matching too; resuming carries on.
            if (localDownloadsPaused()) return;
            const item = Object.values(get().items).find(i => i.status === "pending");
            if (!item) return;
            await processItem(item);
        }
    } finally {
        processing = false;
        if (
            !refused &&
            Object.values(get().items).some(i => i.status === "pending") &&
            generation === myGeneration &&
            get().source === "local" &&
            !localDownloadsPaused()
        ) {
            void processQueue();
        }
    }
}

async function processItem(item: ImportItem): Promise<void> {
    const id = item.spotify.spotifyId;
    let online = item.online;

    if (!online) {
        updateItem(id, { status: "matching", error: null });
        try {
            online = await onlineMatch(item.spotify);
        } catch (error) {
            updateItem(id, { status: "unmatched", error: describeOnlineError(error) });
            return;
        }
        if (!get().items[id]) return; // Skipped meanwhile.
        if (!online) {
            updateItem(id, { status: "unmatched", error: "No confident match online." });
            return;
        }
    }

    const local = findInLibrary(online, useLibrary.getState().tracks);
    if (local) {
        updateItem(id, { status: "done", online });
        await applyTargets(get().items[id] ?? item, local);
        return;
    }

    updateItem(id, { status: "downloading", online, error: null });
    await startDownload(online);
}

onDownloadDone((recordingId, track) => {
    // The server places its own imports.
    if (get().source === "server") return;
    for (const item of Object.values(get().items)) {
        if (item.online?.recordingId !== recordingId || item.status === "done") continue;
        updateItem(item.spotify.spotifyId, { status: "done", error: null });
        void applyTargets(item, track);
    }
});

// A job that leaves without finishing was dismissed (or failed: it stays as failed).
useDownloads.subscribe((state, previous) => {
    if (state.jobs === previous.jobs || get().source === "server") return;
    for (const item of Object.values(get().items)) {
        const recordingId = item.online?.recordingId;
        if (item.status !== "downloading" || !recordingId) continue;
        const job = state.jobs[recordingId];
        if (previous.jobs[recordingId] && !job) {
            updateItem(item.spotify.spotifyId, { status: "cancelled", error: "Download cancelled." });
        } else if (job?.state === "failed") {
            updateItem(item.spotify.spotifyId, { status: "unmatched", error: job.error });
        }
    }
});

// Downloads resumed: matching carries on.
onLocalResume(() => {
    if (get().source === "local") void processQueue();
});

/** Continues an import interrupted by closing the app, once the library is loaded. */
export function resumeImports(): void {
    const start = () => {
        if (get().source === "local" && Object.values(get().items).some(i => i.status === "pending")) void processQueue();
    };
    if (useLibrary.getState().status === "ready") return start();
    const stop = useLibrary.subscribe(state => {
        if (state.status !== "ready") return;
        stop();
        start();
    });
}

// ---------- Actions ----------

/** Tries again: re-downloads the same match, or matches again if there's none. */
export function retryItem(spotifyId: string): Promise<void> {
    if (get().source === "server") return onServer("retry", client => client.retryImportItem(spotifyId));
    updateItem(spotifyId, { status: "pending", error: null });
    void processQueue();
    return Promise.resolve();
}

/** Downloads the song the user picked for an item that wasn't matched. */
export function chooseImportMatch(spotifyId: string, online: OnlineTrack): Promise<void> {
    if (get().source === "server") return onServer("use that song", client => client.chooseImportMatch(spotifyId, online));
    updateItem(spotifyId, { status: "pending", online, error: null });
    void processQueue();
    return Promise.resolve();
}

export function skipItem(spotifyId: string): Promise<void> {
    if (get().source === "server") return onServer("skip it", client => client.skipImportItem(spotifyId));
    set(state => {
        const items = { ...state.items };
        delete items[spotifyId];
        return { items };
    });
    return Promise.resolve();
}

export function clearFinished(): Promise<void> {
    if (get().source === "server") return onServer("clear the list", client => client.clearFinishedImports());
    set(state => ({ items: Object.fromEntries(Object.entries(state.items).filter(([, item]) => item.status !== "done" && item.status !== "unmatched" && item.status !== "cancelled")) }));
    return Promise.resolve();
}

export function cancelAll(): Promise<void> {
    if (get().source === "server") return onServer("cancel", client => client.cancelAllImports());
    generation++;
    set(state => ({ items: Object.fromEntries(Object.entries(state.items).filter(([, item]) => item.status === "done")) }));
    return Promise.resolve();
}

/** Clears what's shown (the server was joined or left); the next load picks the right queue. */
export function forgetImports(): void {
    const source = currentSource();
    set({
        ...(source === "local" ? restore() : { items: {}, playlistLinks: {}, positions: {} }),
        fetching: null,
        loaded: source === "local",
        source,
    });
}

/** The Spotify Client ID the phone logs in with (from the user's Spotify app). */
export function spotifyClientId(): string {
    return settings().spotifyClientId ?? "";
}
