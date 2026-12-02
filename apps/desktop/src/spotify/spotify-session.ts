import { create } from "zustand";
import type { SpotifyLibrary, SpotifyUser } from "@music/shared-types";
import { loadSettings, mergeSettings } from "../settings";
import {
    describeSpotifyError,
    spotifyCancelConnect,
    spotifyConnect,
    spotifyDisconnect,
    spotifyLibrary,
    spotifyStatus,
} from "./spotify-api";

type Phase = "unknown" | "disconnected" | "connecting" | "connected";

interface SpotifySessionState {
    phase: Phase;
    clientId: string;
    user: SpotifyUser | null;
    library: SpotifyLibrary | null;
    loadingLibrary: boolean;
    error: string | null;
}

/** Module-level so a login waiting in the browser survives leaving Settings. */
export const useSpotifySession = create<SpotifySessionState>(() => ({
    phase: "unknown",
    clientId: loadSettings().spotifyClientId ?? "",
    user: null,
    library: null,
    loadingLibrary: false,
    error: null,
}));

const set = useSpotifySession.setState;
const get = useSpotifySession.getState;

/**
 * Forgets what's shown and checks again: in server mode the Spotify login
 * is the server's, otherwise this device's.
 */
export function resetSpotifySession(): void {
    set({ phase: "unknown", user: null, library: null, loadingLibrary: false, error: null });
    void refreshSpotifyStatus(false);
}

export function setClientId(clientId: string): void {
    set({ clientId });
    mergeSettings({ spotifyClientId: clientId.trim() || null });
}

/** `loadLibrary`: also fetch the playlists when connected and not loaded yet. */
export async function refreshSpotifyStatus(loadLibrary = true): Promise<void> {
    if (get().phase === "connecting") return;

    try {
        const status = await spotifyStatus();

        set({
            phase: status.connected ? "connected" : "disconnected",
            user: status.user,
            clientId: get().clientId || status.clientId || "",
        });

        if (loadLibrary && status.connected && !get().library) void loadSpotifyLibrary();
    } catch (error) {
        set({ phase: "disconnected", error: describeSpotifyError(error) });
    }
}

export async function connectSpotify(): Promise<void> {
    const clientId = get().clientId.trim();

    set({ phase: "connecting", error: null });

    try {
        const user = await spotifyConnect(clientId);
        set({ phase: "connected", user, library: null });
        void loadSpotifyLibrary();
    } catch (error) {
        const cancelled = typeof error === "object" && error !== null && "kind" in error && error.kind === "cancelled";
        set({ phase: "disconnected", error: cancelled ? null : describeSpotifyError(error) });
    }
}

export function cancelSpotifyConnect(): void {
    void spotifyCancelConnect();
}

export async function disconnectSpotify(): Promise<void> {
    await spotifyDisconnect().catch(() => undefined);
    set({ phase: "disconnected", user: null, library: null, error: null });
}

export async function loadSpotifyLibrary(): Promise<void> {
    set({ loadingLibrary: true, error: null });

    try {
        set({ library: await spotifyLibrary() });
    } catch (error) {
        set({ error: describeSpotifyError(error) });
        // A revoked login logs out on the Rust side; reflect that.
        void refreshSpotifyStatus(false);
    } finally {
        set({ loadingLibrary: false });
    }
}
