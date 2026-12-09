import { create } from "zustand";
import { readJson, writeJson } from "./platform/storage";
import type { SongQuality } from "@music/api-client";
import { DEFAULT_AUDIO_EFFECTS, isAudioEffectsSettings, type AudioEffectsSettings } from "@music/shared-types";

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
}

export interface Settings {
    /** The server this phone joined, or null: then it plays its own music folder. */
    server: ServerConnection | null;
    /**
     * Syncing with the person's other devices on the same network, with no
     * server (Settings > Sync devices). Never on together with a server.
     */
    peer: boolean;
    /** The phone's music folder (a path such as /storage/emulated/0/Music), or null before one is chosen. */
    musicFolder: string | null;
    /**
     * The user confirmed `musicFolder` as where songs are saved, and the app
     * may save there. Kept with the settings, so only a reinstall or cleared
     * app data asks again.
     */
    musicFolderConfirmed: boolean;
    /** Playlists (and "liked" for Liked Songs) kept on the phone to play offline. */
    downloadedPlaylists: string[];
    /** Single songs kept on the phone to play offline. */
    keptSongs: string[];
    /** The most the cache of played songs may hold, in MB. */
    cacheLimitMb: number;
    /** Songs from the server as they are, or smaller (128 kbps) copies that download faster on a slow link. */
    songQuality: SongQuality;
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
    /** The phone's own downloads (no server connected) are paused. */
    downloadsPaused: boolean;
    /** Settings > Equalizer, as on the desktop. */
    audioEffects: AudioEffectsSettings;
}

const KEY = "music-settings";
const DEFAULTS: Settings = {
    server: null,
    peer: false,
    musicFolder: null,
    musicFolderConfirmed: false,
    downloadedPlaylists: [],
    keptSongs: [],
    cacheLimitMb: 1024,
    songQuality: "original",
    shuffle: false,
    looping: true,
    repeatOne: false,
    playerKeepAwake: false,
    ambientAfterSeconds: 0,
    toasts: true,
    toastPosition: "top",
    spotifyClientId: null,
    downloadsPaused: false,
    audioEffects: DEFAULT_AUDIO_EFFECTS,
};

export const useSettings = create<Settings>(() => {
    const stored = readJson<Partial<Settings>>(KEY, {});
    // Equalizer settings that don't make sense are reset on their own.
    const audioEffects = { ...DEFAULT_AUDIO_EFFECTS, ...stored.audioEffects };
    return {
        ...DEFAULTS,
        ...stored,
        audioEffects: isAudioEffectsSettings(audioEffects) ? audioEffects : DEFAULT_AUDIO_EFFECTS,
    };
});

export function settings(): Settings {
    return useSettings.getState();
}

export function updateSettings(change: Partial<Settings>): void {
    useSettings.setState(change);
    writeJson(KEY, useSettings.getState());
}
