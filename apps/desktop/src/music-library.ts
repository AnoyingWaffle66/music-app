import { Channel, invoke } from "@tauri-apps/api/core";
import { initialScanProgress, type LibraryData, type ScanProgress } from "@music/shared-types";
import { create } from "zustand";

export const useLibraryScanProgress = create<{ local: ScanProgress | null; server: ScanProgress | null }>(() => ({
    local: null,
    server: null,
}));

let activeScan = 0;
let serverProgressVersion = 0;

export function setServerScanProgress(progress: ScanProgress | null) {
    serverProgressVersion++;
    useLibraryScanProgress.setState({ server: progress });
}

export async function recoverServerScanProgress(read: () => Promise<{ progress?: ScanProgress | null }>) {
    const version = serverProgressVersion;
    const { progress } = await read();
    if (version === serverProgressVersion) setServerScanProgress(progress ?? null);
}

export async function scanMusicFolder(path: string, rebuildCache = false): Promise<LibraryData> {
    const scan = ++activeScan;
    useLibraryScanProgress.setState({ local: initialScanProgress });
    const progress = new Channel<ScanProgress>();
    progress.onmessage = update => {
        if (scan === activeScan) useLibraryScanProgress.setState({ local: update });
    };
    try {
        return await invoke<LibraryData>("scan_music_folder", { path, progress, rebuildCache });
    } finally {
        if (scan === activeScan) {
            activeScan++;
            useLibraryScanProgress.setState({ local: null });
        }
    }
}
/** Each uri's path-based id from before ids came from the audio. */
export async function legacyTrackIds(uris: string[]): Promise<Record<string, string>> {
    return await invoke<Record<string, string>>("legacy_track_ids", { uris });
}
