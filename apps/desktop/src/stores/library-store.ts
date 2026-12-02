import { create } from "zustand";
import { open } from "@tauri-apps/plugin-dialog";
import type { Track } from "@music/shared-types";
import { invoke } from "@tauri-apps/api/core";
import { scanMusicFolder } from "../music-library";
import { loadSettings, mergeSettings } from "../settings";

type ScanStatus = "idle" | "scanning" | "ready" | "error";

/** Where the library in the store came from. */
export type LibrarySource = "local" | "server";

interface LibraryState {
    /** Every scanned track, sorted by title. */
    tracks: Track[];
    byId: Map<string, Track>;
    musicFolder: string | null;
    status: ScanStatus;
    error: string | null;
    source: LibrarySource;
    /** Server mode, but the server couldn't be reached: the list is the
     *  copy saved last time, and only cached songs play. */
    offline: boolean;

    /** Scans `folder` and replaces the library. Does not touch the queue. */
    scan: (folder: string) => Promise<Track[]>;
    /**
     * Reloads the library from where the settings say it comes from: the
     * server in server mode, else the music folder. Resolves with the tracks
     * (empty when there's no library yet).
     */
    refresh: () => Promise<Track[]>;
    /** Server mode: reloads the server's songs without a loading state
     *  (another device changed them). Does nothing in local mode. */
    refreshQuietly: () => Promise<void>;
    /**
     * Adds or replaces tracks (e.g. a finished download) without rescanning,
     * keeping the title order.
     */
    addTracks: (tracks: Track[]) => void;
    /** Removes tracks by id (e.g. a file replaced by one at a new path). */
    removeTracks: (ids: string[]) => void;
    /** Asks for a folder, scans it and remembers it for next launch. */
    selectMusicFolder: () => Promise<void>;
}

/** Same order as the Rust scanner: lowercased title. */
function byTitle(a: Track, b: Track): number {
    const x = a.title.toLowerCase();
    const y = b.title.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
}

function mergeTracks(existing: Track[], added: Track[]): Track[] {
    const addedIds = new Set(added.map(track => track.id));

    return existing
        .filter(track => !addedIds.has(track.id))
        .concat(added)
        .sort(byTitle);
}

/**
 * Tracks added while a scan runs. The scan's result replaces the library
 * and may have walked the folder before the file arrived, so they're merged
 * back in afterwards.
 */
let addedDuringScan: Track[] = [];

/**
 * Tracks removed while a scan runs (e.g. deleted songs). The scan may have
 * walked the folder before the file went, so they're filtered out of its
 * result.
 */
let removedDuringScan = new Set<string>();

/** The uri a server song is played by; see src-tauri/src/server_cache.rs. */
export function serverTrackUri(id: string, serverPath: string): string {
    const extension = serverPath.match(/\.([A-Za-z0-9]{1,5})$/)?.[1]?.toLowerCase() ?? "mp3";
    return `musicserver:${id}.${extension}`;
}

export function isServerTrack(track: Pick<Track, "uri">): boolean {
    return track.uri.startsWith("musicserver:");
}

/** Whether the library is the server's (so songs can't be edited here yet). */
export function isServerLibrary(): boolean {
    return useLibraryStore.getState().source === "server";
}

/** The server's songs: fresh when connected, else the copy saved last time. */
async function fetchServerTracks(): Promise<{ tracks: Track[]; offline: boolean }> {
    const connection = loadSettings().server;
    if (!connection) return { tracks: [], offline: false };

    // Lazy: the server session imports stores that import this one.
    const { serverClient } = await import("../server/server-session");
    const { ApiError } = await import("@music/api-client");

    try {
        const listing = await (await serverClient()).library();
        const tracks = listing.tracks.map(track => ({ ...track, uri: serverTrackUri(track.id, track.uri) }));

        void invoke("server_library_save", {
            serverId: connection.serverId,
            contents: JSON.stringify(tracks),
        }).catch(error => console.error(`Failed to save the server library for offline use: ${error}`));

        return { tracks, offline: false };
    } catch (error) {
        if (!(error instanceof ApiError && error.kind === "network")) throw error;

        const saved = await invoke<string | null>("server_library_load", { serverId: connection.serverId });
        return { tracks: saved === null ? [] : (JSON.parse(saved) as Track[]), offline: true };
    }
}

/**
 * The library with a server: the server's songs, plus this device's
 * music-folder songs the server doesn't have yet (sync uploads them).
 * Songs on both play from the local file (the native side is told which).
 */
async function loadServerTracks(): Promise<{ tracks: Track[]; offline: boolean }> {
    const folder = loadSettings().musicFolder;
    const [server, local] = await Promise.all([
        fetchServerTracks(),
        folder ? scanMusicFolder(folder).catch(() => [] as Track[]) : Promise.resolve([] as Track[]),
    ]);

    const onServer = new Set(server.tracks.map(track => track.id));
    const localFiles: Record<string, string> = {};
    const localOnly: Track[] = [];

    for (const track of local) {
        if (onServer.has(track.id)) localFiles[track.id] = track.uri;
        else localOnly.push(track);
    }

    void invoke("server_set_local_files", { files: localFiles }).catch(() => {});

    const tracks = localOnly.length > 0 ? mergeTracks(server.tracks, localOnly) : server.tracks;
    return { tracks, offline: server.offline };
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
    tracks: [],
    byId: new Map(),
    musicFolder: null,
    status: "idle",
    error: null,
    source: "local",
    offline: false,

    scan: async folder => {
        set({ status: "scanning", error: null, musicFolder: folder });
        addedDuringScan = [];
        removedDuringScan = new Set();

        try {
            const found = await scanMusicFolder(folder);
            const scanned =
                removedDuringScan.size > 0
                    ? found.filter(track => !removedDuringScan.has(track.id))
                    : found;
            // Downloads that landed in a previous folder don't belong here.
            const late = addedDuringScan.filter(track => track.uri.startsWith(folder));
            const tracks = late.length > 0 ? mergeTracks(scanned, late) : scanned;
            addedDuringScan = [];
            removedDuringScan = new Set();

            // Before the library is published, so nothing (e.g. restoring the
            // saved queue) reads ids in the old scheme. Imported lazily, as
            // it depends on stores that depend on this one.
            const { migrateLegacyTrackIds } = await import("../track-id-migration");
            await migrateLegacyTrackIds(tracks);

            set({
                tracks,
                byId: new Map(tracks.map(track => [track.id, track])),
                status: "ready",
                source: "local",
                offline: false,
            });

            return tracks;
        } catch (error) {
            set({ status: "error", error: String(error) });
            throw error;
        }
    },

    refresh: async () => {
        const settings = loadSettings();

        if (settings.server) {
            set({ status: "scanning", error: null, musicFolder: settings.musicFolder });

            try {
                const { tracks, offline } = await loadServerTracks();

                set({
                    tracks,
                    byId: new Map(tracks.map(track => [track.id, track])),
                    status: "ready",
                    source: "server",
                    offline,
                });

                return tracks;
            } catch (error) {
                const { describeServerError } = await import("../server/server-session");
                set({ status: "error", error: describeServerError(error), source: "server" });
                throw error;
            }
        }

        const folder = settings.musicFolder ?? get().musicFolder;

        if (!folder) {
            set({ tracks: [], byId: new Map(), status: "idle", source: "local", offline: false });
            return [];
        }

        return get().scan(folder);
    },

    refreshQuietly: async () => {
        if (get().source !== "server" || get().status === "scanning") return;

        try {
            const { tracks, offline } = await loadServerTracks();

            if (get().source !== "server") return;

            set({ tracks, byId: new Map(tracks.map(track => [track.id, track])), offline, error: null });
        } catch (error) {
            console.warn(`Couldn't refresh the server's songs: ${error}`);
        }
    },

    addTracks: added => {
        if (added.length === 0) return;

        if (get().status === "scanning") {
            addedDuringScan.push(...added);
            added.forEach(track => removedDuringScan.delete(track.id));
        }

        set(state => {
            const tracks = mergeTracks(state.tracks, added);
            return { tracks, byId: new Map(tracks.map(track => [track.id, track])) };
        });
    },

    removeTracks: ids => {
        if (ids.length === 0) return;

        const removed = new Set(ids);
        addedDuringScan = addedDuringScan.filter(track => !removed.has(track.id));

        if (get().status === "scanning") ids.forEach(id => removedDuringScan.add(id));

        set(state => {
            const tracks = state.tracks.filter(track => !removed.has(track.id));
            return { tracks, byId: new Map(tracks.map(track => [track.id, track])) };
        });
    },

    selectMusicFolder: async () => {
        const folder = await open({ directory: true, multiple: false });

        if (!folder || Array.isArray(folder)) return;

        try {
            const tracks = await get().scan(folder);

            mergeSettings({ musicFolder: folder });
            console.log(`Loaded ${tracks.length} tracks`);
        } catch (error) {
            console.error(`Failed to scan music folder: ${error}`);
        }
    },
}));

/** Resolves track ids against the library, dropping ones that no longer exist. */
export function resolveTracks(trackIds: string[], byId: Map<string, Track>): Track[] {
    return trackIds.flatMap(id => byId.get(id) ?? []);
}
