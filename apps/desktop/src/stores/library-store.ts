import { create } from "zustand";
import { open } from "@tauri-apps/plugin-dialog";
import type { LibraryData, Track } from "@music/shared-types";
import { emptyLibrary, mergeLibraries } from "@music/library";
import { invoke } from "@tauri-apps/api/core";
import { scanMusicFolder } from "../music-library";
import { loadSettings, mergeSettings } from "../settings";

type ScanStatus = "idle" | "scanning" | "ready" | "error";

/** Where the library in the store came from. */
export type LibrarySource = "local" | "server";

interface LibraryState {
    /** Every scanned track, sorted by title. */
    tracks: Track[];
    catalog: LibraryData;
    byId: Map<string, Track>;
    musicFolder: string | null;
    status: ScanStatus;
    error: string | null;
    source: LibrarySource;
    /** Changes when the artwork files are rebuilt, even if their paths stay the same. */
    artworkRevision: number;
    /** Server mode, but the server couldn't be reached: the list is the
     *  copy saved last time, and only cached songs play. */
    offline: boolean;

    /** Scans `folder` and replaces the library. Does not touch the queue. */
    scan: (folder: string, rebuildCache?: boolean) => Promise<Track[]>;
    /**
     * Reloads the library from where the settings say it comes from: the
     * server in server mode, else the music folder. Resolves with the tracks
     * (empty when there's no library yet).
     */
    refresh: (rebuildCache?: boolean) => Promise<Track[]>;
    /** Server mode: reloads the server's songs without a loading state
     *  (another device changed them). Does nothing in local mode. */
    refreshQuietly: () => Promise<void>;
    /**
     * Adds or replaces tracks (e.g. a finished download) without rescanning,
     * while refreshing the scanner's listing.
     */
    addTracks: (tracks: Track[]) => void;
    /** Removes tracks by id (e.g. a file replaced by one at a new path). */
    removeTracks: (ids: string[]) => void;
    /** Asks for a folder, scans it and remembers it for next launch. */
    selectMusicFolder: () => Promise<void>;
}

function mergeTracks(existing: Track[], added: Track[]): Track[] {
    const byId = new Map(existing.map(track => [track.id, track]));
    for (const track of added) byId.set(track.id, track);
    return [...byId.values()];
}

let pendingRefresh: ReturnType<typeof setTimeout> | undefined;

function scheduleCatalogRefresh() {
    if (pendingRefresh !== undefined) return;
    pendingRefresh = setTimeout(() => {
        pendingRefresh = undefined;
        const library = useLibraryStore.getState();
        if (library.status === "scanning") {
            scheduleCatalogRefresh();
        } else if (library.source === "server") {
            void library.refreshQuietly();
        } else if (library.musicFolder) {
            void library.scan(library.musicFolder).catch(error => console.warn(error));
        }
    }, 250);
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
async function fetchServerTracks(): Promise<{ catalog: LibraryData; offline: boolean }> {
    const connection = loadSettings().server;
    if (!connection) return { catalog: emptyLibrary, offline: false };

    // Lazy: the server session imports stores that import this one.
    const { serverClient } = await import("../server/server-session");
    const { ApiError } = await import("@music/api-client");

    try {
        const listing = await (await serverClient()).library();
        const tracks = listing.tracks.map(track => ({ ...track, uri: serverTrackUri(track.id, track.uri) }));

        const catalog = { ...listing, tracks };
        void invoke("server_library_save", {
            serverId: connection.serverId,
            contents: JSON.stringify(catalog),
        }).catch(error => console.error(`Failed to save the server library for offline use: ${error}`));

        return { catalog, offline: false };
    } catch (error) {
        if (!(error instanceof ApiError && error.kind === "network")) throw error;

        const saved = await invoke<string | null>("server_library_load", { serverId: connection.serverId });
        const catalog = saved === null ? null : (JSON.parse(saved) as LibraryData);
        return { catalog: Array.isArray(catalog?.tracks) ? catalog : emptyLibrary, offline: true };
    }
}

/**
 * The library with a server: the server's songs, plus this device's
 * music-folder songs the server doesn't have yet (sync uploads them).
 * Songs on both play from the local file (the native side is told which).
 */
async function loadServerTracks(folder: string | null, rebuildCache = false) {
    const localScan = folder ? scanMusicFolder(folder, rebuildCache) : Promise.resolve(emptyLibrary);
    const [server, local] = await Promise.all([
        fetchServerTracks(),
        rebuildCache ? localScan : localScan.catch(() => emptyLibrary),
    ]);

    const onServer = new Set(server.catalog.tracks.map(track => track.id));
    const localFiles: Record<string, string> = {};

    for (const track of local.tracks) {
        if (onServer.has(track.id)) localFiles[track.id] = track.uri;
    }

    return { catalog: mergeLibraries(server.catalog, local), offline: server.offline, localFiles };
}

const startupSettings = loadSettings();

export const useLibraryStore = create<LibraryState>((set, get) => ({
    tracks: [],
    catalog: emptyLibrary,
    byId: new Map(),
    musicFolder: startupSettings.musicFolder,
    status: startupSettings.musicFolder || startupSettings.server ? "scanning" : "idle",
    error: null,
    source: startupSettings.server ? "server" : "local",
    artworkRevision: 0,
    offline: false,

    scan: async (folder, rebuildCache = false) => {
        set({ status: "scanning", error: null, musicFolder: folder });
        addedDuringScan = [];
        removedDuringScan = new Set();

        try {
            const catalog = await scanMusicFolder(folder, rebuildCache);
            const found = catalog.tracks;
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
                catalog,
                byId: new Map(tracks.map(track => [track.id, track])),
                status: "ready",
                source: "local",
                artworkRevision: get().artworkRevision + Number(rebuildCache),
                offline: false,
            });

            return tracks;
        } catch (error) {
            set({ status: "error", error: String(error) });
            throw error;
        }
    },

    refresh: async (rebuildCache = false) => {
        const settings = loadSettings();
        const musicFolder = rebuildCache ? get().musicFolder : settings.musicFolder;

        if (settings.server) {
            set({ status: "scanning", error: null, musicFolder });

            try {
                const { catalog, offline, localFiles } = await loadServerTracks(musicFolder, rebuildCache);
                const { tracks } = catalog;

                void invoke("server_set_local_files", { files: localFiles }).catch(() => {});
                set({
                    tracks,
                    catalog,
                    byId: new Map(tracks.map(track => [track.id, track])),
                    status: "ready",
                    source: "server",
                    artworkRevision: get().artworkRevision + Number(rebuildCache),
                    offline,
                });

                return tracks;
            } catch (error) {
                const { describeServerError } = await import("../server/server-session");
                set({ status: "error", error: describeServerError(error), source: "server" });
                throw error;
            }
        }

        const folder = musicFolder ?? get().musicFolder;

        if (!folder) {
            set({ tracks: [], catalog: emptyLibrary, byId: new Map(), status: "idle", source: "local", offline: false });
            return [];
        }

        return get().scan(folder, rebuildCache);
    },

    refreshQuietly: async () => {
        const { source, status, artworkRevision } = get();
        if (source !== "server" || status === "scanning") return;

        try {
            const { catalog, offline, localFiles } = await loadServerTracks(loadSettings().musicFolder);
            const { tracks } = catalog;
            const current = get();

            if (current.source !== "server" || current.status === "scanning" || current.artworkRevision !== artworkRevision) {
                return;
            }

            void invoke("server_set_local_files", { files: localFiles }).catch(() => {});
            set({ tracks, catalog, byId: new Map(tracks.map(track => [track.id, track])), offline, error: null });
        } catch (error) {
            console.warn(`Couldn't refresh the server's songs: ${error}`);
        }
    },

    addTracks: added => {
        if (added.length === 0) return;
        scheduleCatalogRefresh();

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
        scheduleCatalogRefresh();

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
