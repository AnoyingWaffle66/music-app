import { invoke } from "@tauri-apps/api/core";
import type { Track } from "@music/shared-types";

export async function scanMusicFolder(path: string): Promise<Track[]> {
    return await invoke<Track[]>("scan_music_folder", {
        path
    });
}
/** Each uri's path-based id from before ids came from the audio. */
export async function legacyTrackIds(uris: string[]): Promise<Record<string, string>> {
    return await invoke<Record<string, string>>("legacy_track_ids", { uris });
}
