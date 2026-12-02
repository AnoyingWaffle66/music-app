import type { Track } from "@music/shared-types";
import { legacyTrackIds } from "./music-library";
import { loadQueueSnapshot, saveQueueSnapshot } from "./settings";
import { replaceTrackIds } from "./stores/collections-store";
import { remapImportTrackIds } from "./spotify/import-store";

/**
 * Set once ids saved under the old scheme (a hash of the file's path) have
 * been moved to content ids (a hash of the audio; see `content_track_id` in
 * src-tauri/src/commands/music.rs).
 */
const MIGRATED_KEY = "music-track-ids-migrated";

let running: Promise<void> | null = null;

/**
 * Moves every saved reference to a track (playlists, likes, the saved queue
 * and Spotify import positions) from its old path-based id to its content
 * id, once, after the first scan that finds songs. Deleted songs keep their
 * old ids: their files are gone, so they have no content id, and playlists
 * keep referring to them by the old one.
 *
 * Must finish before the saved queue is restored. Failures are logged and
 * retried on the next scan.
 */
export function migrateLegacyTrackIds(library: Track[]): Promise<void> {
    if (library.length === 0 || localStorage.getItem(MIGRATED_KEY)) return Promise.resolve();

    running ??= migrate(library)
        .then(() => localStorage.setItem(MIGRATED_KEY, "1"))
        .catch(error => console.error(`Failed to migrate track ids: ${error}`))
        .finally(() => {
            running = null;
        });

    return running;
}

async function migrate(library: Track[]): Promise<void> {
    const legacy = await legacyTrackIds(library.map(track => track.uri));
    const changes = new Map<string, string>();

    for (const track of library) {
        const oldId = legacy[track.uri];
        if (oldId && oldId !== track.id) changes.set(oldId, track.id);
    }

    if (changes.size === 0) return;

    const snapshot = loadQueueSnapshot();

    if (snapshot) {
        saveQueueSnapshot({
            ...snapshot,
            trackIds: snapshot.trackIds.map(id => changes.get(id) ?? id),
        });
    }

    remapImportTrackIds(changes);

    // Last, so a failure here retries the whole migration; the steps above
    // are idempotent because old ids never collide with content ids.
    await replaceTrackIds(changes);
}
