import { create } from "zustand";
import { readJson, writeJson } from "./platform/storage";

/**
 * The server this phone joined: the user's account on a Linux machine,
 * reached over SSH. Secrets (this phone's SSH key and its server token) are
 * in the secure store, not here.
 */
export interface ServerConnection {
    /** A Tailscale name, hostname or IP. */
    host: string;
    port: number;
    /** The account on that machine. */
    user: string;
    /** The machine's SSH identity, remembered when joining; a change is refused. */
    hostKey: string;
    serverId: string;
    serverName: string;
    /** This phone's id on the server. */
    deviceId: string;
    /** Whether to sync the phone's own collections and music folder. Older connections default to copying. */
    copyLocalLibrary?: boolean;
}

export interface Settings {
    /** The server this phone joined, or null: then it plays its own music folder. */
    server: ServerConnection | null;
    /** The phone's music folder (a path such as /storage/emulated/0/Music), or null before one is chosen. */
    musicFolder: string | null;
    /** Playlists (and "liked" for Liked Songs) kept on the phone to play offline. */
    downloadedPlaylists: string[];
    /** Single songs kept on the phone to play offline. */
    keptSongs: string[];
    /** The most the cache of played songs may hold, in MB. */
    cacheLimitMb: number;
    shuffle: boolean;
    /** Start over at the end of the queue. */
    looping: boolean;
    /** Play the current song over and over. */
    repeatOne: boolean;
    /** Keep the screen on while the player is open and playing. */
    playerKeepAwake: boolean;
    /** Fade the player's controls after this long without a touch (0: never). */
    ambientAfterSeconds: number;
    /** Show short messages ("Added to …", errors). */
    toasts: boolean;
    /** Where they show. */
    toastPosition: "top" | "bottom";
    /** The Client ID of the user's own Spotify app, for logging in to Spotify. */
    spotifyClientId: string | null;
}

const KEY = "music-settings";
const DEFAULTS: Settings = {
    server: null,
    musicFolder: null,
    downloadedPlaylists: [],
    keptSongs: [],
    cacheLimitMb: 1024,
    shuffle: false,
    looping: true,
    repeatOne: false,
    playerKeepAwake: false,
    ambientAfterSeconds: 0,
    toasts: true,
    toastPosition: "top",
    spotifyClientId: null,
};

export const useSettings = create<Settings>(() => ({
    ...DEFAULTS,
    ...readJson<Partial<Settings>>(KEY, {}),
}));

export function settings(): Settings {
    return useSettings.getState();
}

export function updateSettings(change: Partial<Settings>): void {
    useSettings.setState(change);
    writeJson(KEY, useSettings.getState());
}
