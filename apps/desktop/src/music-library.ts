import { invoke } from "@tauri-apps/api/core";
import type { Track } from "@music/shared-types";

export async function scanMusicFolder(path: string): Promise<Track[]> {
    return await invoke<Track[]>("scan_music_folder", {
        path
    });
}