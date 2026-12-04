import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { hasServer, loadSettings, mergeSettings } from "../settings";
import { useServerSession } from "../server/server-session";

/**
 * Pausing downloads: queued ones wait, running ones finish, and Spotify
 * import matching stops. While a server is connected downloads run there,
 * so the flag shown and changed is the server's (shared by every device);
 * otherwise this app's own, kept across restarts.
 */
interface PauseState {
    local: boolean;
    /** null until the server has said. */
    server: boolean | null;
}

export const useDownloadPause = create<PauseState>(() => ({ local: loadSettings().downloadsPaused, server: null }));

function serverOnline(): boolean {
    return hasServer() && useServerSession.getState().status.kind === "online";
}

/** Whether the downloads in use (the server's, or this app's) are paused. */
export function useDownloadsPaused(): boolean {
    const online = useServerSession(state => state.status.kind === "online") && hasServer();
    return useDownloadPause(state => (online && state.server !== null ? state.server : state.local));
}

/** This app's own downloads and import matching are paused. */
export function localDownloadsPaused(): boolean {
    return useDownloadPause.getState().local;
}

/** Pauses or resumes the downloads in use. Rejects when the server can't be told. */
export async function setDownloadsPaused(paused: boolean): Promise<void> {
    if (serverOnline()) {
        const { serverClient } = await import("../server/server-session");
        await (await serverClient()).setDownloadsPaused(paused);
        useDownloadPause.setState({ server: paused });
        return;
    }

    useDownloadPause.setState({ local: paused });
    mergeSettings({ downloadsPaused: paused });
    await invoke("set_downloads_paused", { paused });
    if (!paused) {
        const { continueSpotifyImport } = await import("../spotify/import-store");
        continueSpotifyImport();
    }
}

/** Tells the backend the saved flag. Once, at start. */
export function applySavedDownloadPause(): void {
    void invoke("set_downloads_paused", { paused: localDownloadsPaused() }).catch(error =>
        console.warn(`Couldn't apply the download pause: ${error}`),
    );
}

/** A `downloadsPaused` event from the server. */
export function applyServerDownloadPause(paused: boolean): void {
    useDownloadPause.setState({ server: paused });
}

/** The server's flag, after (re)connecting. */
export async function loadServerDownloadPause(): Promise<void> {
    try {
        const { serverClient } = await import("../server/server-session");
        applyServerDownloadPause(await (await serverClient()).downloadsPaused());
    } catch {
        // An older server without pausing: never paused.
        applyServerDownloadPause(false);
    }
}
