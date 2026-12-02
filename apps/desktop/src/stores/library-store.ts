import { create } from "zustand";
import { open } from "@tauri-apps/plugin-dialog";
import type { Track } from "@music/shared-types";
import { scanMusicFolder } from "../music-library";
import { mergeSettings } from "../settings";

type ScanStatus = "idle" | "scanning" | "ready" | "error";

interface LibraryState {
    /** Every scanned track, sorted by title. */
    tracks: Track[];
    byId: Map<string, Track>;
    musicFolder: string | null;
    status: ScanStatus;
    error: string | null;

    /** Scans `folder` and replaces the library. Does not touch the queue. */
    scan: (folder: string) => Promise<Track[]>;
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

export const useLibraryStore = create<LibraryState>((set, get) => ({
    tracks: [],
    byId: new Map(),
    musicFolder: null,
    status: "idle",
    error: null,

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
            });

            return tracks;
        } catch (error) {
            set({ status: "error", error: String(error) });
            throw error;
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
