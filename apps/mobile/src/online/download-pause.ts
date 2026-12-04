import { create } from "zustand";
import * as Core from "../../modules/music-core";
import { serverClient, useSession } from "../server/session";
import { settings, updateSettings, useSettings } from "../settings";
import { notify } from "../ui/toast-store";
import { describeOnlineError } from "./online-search";
import { usingServer } from "./local-online";

/**
 * Pausing downloads: queued ones wait, running ones finish, and Spotify
 * import matching stops. While the server is connected downloads run there,
 * so the flag shown and changed is the server's (shared by every device);
 * otherwise the phone's own, kept across restarts.
 */
interface PauseState {
    /** null until the server has said. */
    server: boolean | null;
}

const usePause = create<PauseState>(() => ({ server: null }));

/** Whether the downloads in use (the server's, or the phone's) are paused. */
export function useDownloadsPaused(): boolean {
    const connected = useSession(state => state.status.kind === "online");
    const hasServer = useSettings(state => state.server !== null);
    const online = connected && hasServer;
    const local = useSettings(state => state.downloadsPaused);
    const server = usePause(state => state.server);
    return online && server !== null ? server : local;
}

/** The phone's own downloads and import matching are paused. */
export function localDownloadsPaused(): boolean {
    return settings().downloadsPaused;
}

const resumeListeners = new Set<() => void>();

/** Told when the phone's own downloads are resumed (the import carries on). */
export function onLocalResume(listener: () => void): () => void {
    resumeListeners.add(listener);
    return () => resumeListeners.delete(listener);
}

/** Pauses or resumes the downloads in use. */
export async function setDownloadsPaused(paused: boolean): Promise<void> {
    try {
        if (usingServer()) {
            await (await serverClient()).setDownloadsPaused(paused);
            usePause.setState({ server: paused });
            return;
        }
        updateSettings({ downloadsPaused: paused });
        await Core.call("setDownloadsPaused", { paused });
        if (!paused) resumeListeners.forEach(listener => listener());
    } catch (error) {
        notify(`Couldn't ${paused ? "pause" : "resume"} downloads: ${describeOnlineError(error)}`);
    }
}

/** Tells music-core the saved flag. At start, before any download. */
export async function applySavedDownloadPause(): Promise<void> {
    await Core.call("setDownloadsPaused", { paused: localDownloadsPaused() }).catch(error =>
        console.warn(`Couldn't apply the download pause: ${error}`),
    );
}

/** A `downloadsPaused` event from the server. */
export function applyServerDownloadPause(paused: boolean): void {
    usePause.setState({ server: paused });
}

/** The server's flag, after (re)connecting. */
export async function loadServerDownloadPause(): Promise<void> {
    try {
        applyServerDownloadPause(await (await serverClient()).downloadsPaused());
    } catch {
        // An older server without pausing: never paused.
        applyServerDownloadPause(false);
    }
}
