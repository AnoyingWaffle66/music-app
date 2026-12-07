import { create } from "zustand";
import type { LikedTrack, OnlineTrack, SpotifyPlaylist, SpotifyTrack, Track } from "@music/shared-types";
import { describeOnlineError } from "../online/online-api";
import { localDownloadsPaused } from "../online/download-pause";
import { onDownloadDone, useDownloadStore } from "../online/download-store";
import { findInLibrary, findMatchInLibrary } from "../online/library-match";
import { useLibraryStore } from "../stores/library-store";
import {
    appendToPlaylist,
    createPlaylist,
    likeTracks,
    movePlaylistEntry,
    useCollectionsStore,
} from "../stores/collections-store";
import { onlineMatch, spotifyOnServer, spotifyTracks } from "./spotify-api";

/**
 * Spotify imports: which songs still need to be found and downloaded, and
 * where each one goes once it's in the library.
 *
 * Songs already in the library are added to playlists / liked immediately.
 * The rest become {@link ImportItem}s that are matched online (Deezer, then MusicBrainz) one at
 * a time and handed to the download store; when a download finishes, the
 * song is added to its playlists (at its Spotify position) and liked.
 */

export type ImportTarget =
    | { kind: "liked"; likedAt: string }
    | { kind: "playlist"; playlistId: string; position: number };

export type ImportStatus =
    /** Waiting to be matched (or, with `online`, to be downloaded). */
    | "pending"
    | "matching"
    /** Handed to the download store; its job shows the progress. */
    | "downloading"
    /** No confident online match; the user can pick one. */
    | "unmatched"
    /** The download was dismissed before finishing. */
    | "cancelled"
    | "done";

export interface ImportItem {
    spotify: SpotifyTrack;
    status: ImportStatus;
    /** The online track it was matched to. */
    online: OnlineTrack | null;
    error: string | null;
    targets: ImportTarget[];
}

interface ImportState {
    /** Keyed by Spotify track id. */
    items: Record<string, ImportItem>;
    /** Spotify playlist id → local playlist id, so re-imports update it. */
    playlistLinks: Record<string, string>;
    /** Local playlist id → track id → Spotify position, for ordering late arrivals. */
    positions: Record<string, Record<string, number>>;
    /** Set while playlists are being read from Spotify. */
    fetching: string | null;
    /**
     * Whose import queue this is: this device's (it runs the import), or
     * the server's (server mode: the server runs it; this is a mirror kept
     * current by events, and nothing is saved here).
     */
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
    const empty = { items: {}, playlistLinks: {}, positions: {} };

    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return empty;

        const parsed = JSON.parse(raw) as Persisted;
        if (parsed?.version !== 1 || !Array.isArray(parsed.items)) return empty;

        const items: Record<string, ImportItem> = {};

        for (const item of parsed.items) {
            if (!item?.spotify?.spotifyId || item.status === "done") continue;

            // Matching and downloads don't survive a restart; start them again.
            const status = item.status === "matching" || item.status === "downloading" ? "pending" : item.status;
            items[item.spotify.spotifyId] = { ...item, status };
        }

        return {
            items,
            playlistLinks: parsed.playlistLinks ?? {},
            positions: parsed.positions ?? {},
        };
    } catch {
        return empty;
    }
}

export const useImportStore = create<ImportState>(() => ({
    ...restore(),
    fetching: null,
    source: "local",
}));

const set = useImportStore.setState;
const get = useImportStore.getState;

/* ---------- The server's import queue (server mode) ---------- */

async function server() {
    // Lazy: the server session imports stores that import this module.
    const { serverClient } = await import("../server/server-session");
    return serverClient();
}

function byId(items: ImportItem[]): Record<string, ImportItem> {
    return Object.fromEntries(items.map(item => [item.spotify.spotifyId, item]));
}

/** Shows the server's queue (server mode) or this device's own. */
export async function loadImportsFor(source: "local" | "server"): Promise<void> {
    if (source === "local") {
        set({ ...restore(), fetching: null, source });
        return;
    }

    if (get().source !== "server") set({ items: {}, fetching: null, source });

    try {
        const state = await (await server()).importState();
        if (get().source === "server") {
            set({ items: byId(state.items as ImportItem[]), fetching: state.fetching });
        }
    } catch (error) {
        console.error(`Couldn't load the server's Spotify imports: ${error}`);
    }
}

/** A `spotifyImport` event: an item changed or went, or Spotify is being read. */
export function applyServerImportEvent(payload: {
    item?: ImportItem;
    removed?: string[];
    fetching?: string | null;
}): void {
    if (get().source !== "server") return;

    if (payload.item) {
        const item = payload.item;
        set(state => ({ items: { ...state.items, [item.spotify.spotifyId]: item } }));
    }

    if (payload.removed) {
        const removed = new Set(payload.removed);
        set(state => ({
            items: Object.fromEntries(Object.entries(state.items).filter(([id]) => !removed.has(id))),
        }));
    }

    if ("fetching" in payload) set({ fetching: payload.fetching ?? null });
}

/** Runs a queue action on the server, reporting failures in the console. */
function onServer(action: (client: Awaited<ReturnType<typeof server>>) => Promise<unknown>): void {
    void server()
        .then(action)
        .catch(error => console.error(`Spotify import action failed: ${error}`));
}

useLibraryStore.subscribe((state, previous) => {
    if (state.source !== previous.source) void loadImportsFor(state.source);
});

useImportStore.subscribe((state, previous) => {
    // The server's queue lives on the server.
    if (state.source === "server" || previous.source === "server") return;

    if (
        state.items === previous.items &&
        state.playlistLinks === previous.playlistLinks &&
        state.positions === previous.positions
    ) {
        return;
    }

    const persisted: Persisted = {
        version: 1,
        items: Object.values(state.items).filter(item => item.status !== "done"),
        playlistLinks: state.playlistLinks,
        positions: state.positions,
    };

    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(persisted));
    } catch {
        // Storage full or unavailable; the import still runs this session.
    }
});

function updateItem(spotifyId: string, changes: Partial<ImportItem>): void {
    set(state => {
        const item = state.items[spotifyId];
        return item ? { items: { ...state.items, [spotifyId]: { ...item, ...changes } } } : {};
    });
}

/* ---------- Matching against the library ---------- */

const VARIANT_WORDS = /\b(live|demo|remix|acoustic|instrumental|karaoke|cover|sped up|slowed)\b/i;

/** Mirrors `core_title` in musicbrainz.rs: "Song - Remastered 2011" → "Song". */
export function coreTitle(title: string): string {
    let core = title;
    const dash = core.indexOf(" - ");

    if (dash > 0 && !VARIANT_WORDS.test(core.slice(dash + 3))) core = core.slice(0, dash);

    core = core.replace(/[([]([^)\]]*)[)\]]/g, (whole, inner: string) =>
        /feat|ft\.|with |remaster|explicit/i.test(inner) ? " " : whole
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

    return (
        findMatchInLibrary(input, tracks) ??
        findMatchInLibrary({ ...input, title: coreTitle(track.title) }, tracks)
    );
}

/* ---------- Placing tracks ---------- */

// Playlist writes are serialized so concurrent arrivals see each other.
let placing: Promise<unknown> = Promise.resolve();

function serially<T>(task: () => Promise<T>): Promise<T> {
    const run = placing.then(task);
    placing = run.catch(() => undefined);
    return run;
}

function rememberPositions(playlistId: string, positions: Record<string, number>): void {
    set(state => ({
        positions: {
            ...state.positions,
            [playlistId]: { ...state.positions[playlistId], ...positions },
        },
    }));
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

    if (playlist.entries.indexOf(entry) !== index) {
        await movePlaylistEntry(playlistId, entry.entryId, index);
    }
}

function applyTargets(item: ImportItem, track: Track): Promise<void> {
    return serially(async () => {
        const likes: LikedTrack[] = [];

        for (const target of item.targets) {
            if (target.kind === "liked") {
                likes.push({ trackId: track.id, likedAt: target.likedAt });
            } else {
                await placeInPlaylist(target.playlistId, track.id, target.position);
            }
        }

        await likeTracks(likes);
    });
}

/* ---------- Starting an import ---------- */

export interface ImportSelection {
    liked: boolean;
    playlists: SpotifyPlaylist[];
}

export interface ImportSummary {
    inLibrary: number;
    queued: number;
}

function uniquePlaylistName(name: string): string {
    const taken = new Set(useCollectionsStore.getState().playlists.map(p => p.name.toLowerCase()));

    if (!taken.has(name.toLowerCase())) return name;

    for (let n = 1; ; n++) {
        const candidate = n === 1 ? `${name} (Spotify)` : `${name} (Spotify ${n})`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
    }
}

/** The local playlist for a Spotify playlist: the one made last time, or a new one. */
async function localPlaylistFor(playlist: SpotifyPlaylist): Promise<string | null> {
    const linked = get().playlistLinks[playlist.id];

    if (linked && useCollectionsStore.getState().playlists.some(p => p.id === linked)) return linked;

    const created = await createPlaylist(uniquePlaylistName(playlist.name));
    if (!created) return null;

    set(state => ({ playlistLinks: { ...state.playlistLinks, [playlist.id]: created.id } }));

    return created.id;
}

/** Queues a missing song, merging targets when it's already queued. */
function queue(track: SpotifyTrack, target: ImportTarget, added: Record<string, ImportItem>): void {
    const existing = added[track.spotifyId] ?? get().items[track.spotifyId];
    const restart = !existing || existing.status === "done";

    const base: ImportItem = restart
        ? { spotify: track, status: "pending", online: null, error: null, targets: [] }
        : existing;

    const duplicate = base.targets.some(t =>
        t.kind === "liked" ? target.kind === "liked" : target.kind === "playlist" && t.playlistId === target.playlistId
    );

    added[track.spotifyId] = duplicate ? base : { ...base, targets: [...base.targets, target] };
}

/** The library once any scan running now has finished. */
async function scannedLibrary(): Promise<ReturnType<typeof useLibraryStore.getState>> {
    const state = useLibraryStore.getState();
    if (state.status === "idle") await state.refresh();
    else if (state.status === "scanning") {
        await new Promise<void>(resolve => {
            const stop = useLibraryStore.subscribe(next => {
                if (next.status === "scanning") return;
                stop();
                resolve();
            });
        });
    }
    return useLibraryStore.getState();
}

/**
 * Reads the selection from Spotify, fills playlists/likes with songs already
 * in the library, and queues the rest for matching and download.
 */
export async function importFromSpotify(selection: ImportSelection): Promise<ImportSummary> {
    if (spotifyOnServer()) {
        const { describeServerError } = await import("../server/server-session");

        try {
            return await (await server()).startImport({ liked: selection.liked, playlists: selection.playlists });
        } catch (error) {
            throw new Error(describeServerError(error));
        }
    }

    if (!useLibraryStore.getState().musicFolder) {
        throw new Error("Choose a music folder in Settings first: imported songs are saved there.");
    }
    // Songs already in the folder must be known first, or they'd all be
    // downloaded again.
    const library = (await scannedLibrary()).tracks;
    const added: Record<string, ImportItem> = {};
    let inLibrary = 0;

    try {
        for (const playlist of selection.playlists) {
            set({ fetching: `Reading “${playlist.name}”…` });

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
            await serially(() => appendToPlaylist(playlistId, localIds));
            inLibrary += localIds.length;
        }

        if (selection.liked) {
            set({ fetching: "Reading your Liked Songs…" });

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

            await serially(() => likeTracks(likes));
            inLibrary += likes.length;
        }
    } finally {
        set(state => ({ fetching: null, items: { ...state.items, ...added } }));
    }

    void processQueue();

    return { inLibrary, queued: Object.keys(added).length };
}

/* ---------- Matching and downloading ---------- */

let processing = false;
/** Bumped by `cancelAllImports` so a running loop stops. */
let generation = 0;

async function processQueue(): Promise<void> {
    if (processing) return;
    processing = true;
    const myGeneration = generation;

    try {
        for (;;) {
            // Switched to server mode: those items are the server's to run.
            if (generation !== myGeneration || get().source === "server") return;
            // Paused downloads pause matching too; resuming continues.
            if (localDownloadsPaused()) return;

            const item = Object.values(get().items).find(i => i.status === "pending");
            if (!item) return;

            await processItem(item);
        }
    } finally {
        processing = false;
        // Items queued after the loop decided to stop.
        if (
            Object.values(get().items).some(i => i.status === "pending") &&
            generation === myGeneration &&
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

    const local = findInLibrary(online, useLibraryStore.getState().tracks);

    if (local) {
        updateItem(id, { status: "done", online });
        await applyTargets(get().items[id] ?? item, local);
        return;
    }

    updateItem(id, { status: "downloading", online, error: null });
    await useDownloadStore.getState().start(online);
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

// A job that disappears without finishing was dismissed by the user.
useDownloadStore.subscribe((state, previous) => {
    if (state.jobs === previous.jobs || get().source === "server") return;

    for (const item of Object.values(get().items)) {
        const recordingId = item.online?.recordingId;

        if (item.status === "downloading" && recordingId && previous.jobs[recordingId] && !state.jobs[recordingId]) {
            updateItem(item.spotify.spotifyId, { status: "cancelled", error: "Download cancelled." });
        }
    }
});

/* ---------- Actions for the Downloads page ---------- */

/** Tries again: re-downloads the same match, or re-matches if there's none. */
export function retryImportItem(spotifyId: string): void {
    if (get().source === "server") return onServer(client => client.retryImportItem(spotifyId));

    updateItem(spotifyId, { status: "pending", error: null });
    void processQueue();
}

/** Uses `online` (picked by the user) instead of the automatic match. */
export function chooseImportMatch(spotifyId: string, online: OnlineTrack): void {
    if (get().source === "server") return onServer(client => client.chooseImportMatch(spotifyId, online));

    updateItem(spotifyId, { status: "pending", online, error: null });
    void processQueue();
}

export function skipImportItem(spotifyId: string): void {
    if (get().source === "server") onServer(client => client.skipImportItem(spotifyId));

    set(state => {
        const items = { ...state.items };
        delete items[spotifyId];
        return { items };
    });
}

export function clearFinishedImports(): void {
    if (get().source === "server") onServer(client => client.clearFinishedImports());

    set(state => ({
        items: Object.fromEntries(Object.entries(state.items).filter(([, item]) => item.status !== "done")),
    }));
}

/** Drops every unfinished import item. Running downloads are cancelled by the caller. */
export function cancelAllImports(): void {
    if (get().source === "server") onServer(client => client.cancelAllImports());

    generation++;
    set(state => ({
        items: Object.fromEntries(Object.entries(state.items).filter(([, item]) => item.status === "done")),
    }));
}

/** Carries on matching after downloads were resumed. */
export function continueSpotifyImport(): void {
    if (get().source === "local") void processQueue();
}

/** Continues an import interrupted by closing the app, once the library is loaded. */
export function resumeSpotifyImport(): () => void {
    const start = () => {
        // The server resumes its own imports.
        if (get().source === "server") return;
        if (Object.values(get().items).some(i => i.status === "pending")) void processQueue();
    };

    if (useLibraryStore.getState().status === "ready") {
        start();
        return () => {};
    }

    const unsubscribe = useLibraryStore.subscribe(state => {
        if (state.status === "ready") {
            unsubscribe();
            start();
        }
    });

    return unsubscribe;
}

/** Re-keys the saved Spotify positions from old track ids to new ones. */
export function remapImportTrackIds(changes: ReadonlyMap<string, string>): void {
    const { positions } = get();
    let changed = false;
    const remapped: ImportState["positions"] = {};

    for (const [playlistId, byTrack] of Object.entries(positions)) {
        remapped[playlistId] = {};

        for (const [trackId, position] of Object.entries(byTrack)) {
            const newId = changes.get(trackId) ?? trackId;
            if (newId !== trackId) changed = true;
            remapped[playlistId][newId] ??= position;
        }
    }

    if (changed) set({ positions: remapped });
}
