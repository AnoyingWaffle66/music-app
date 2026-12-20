import * as SecureStore from "expo-secure-store";
import { AppState } from "react-native";
import { create } from "zustand";
import type { PeerLibrary } from "@music/sync";
import * as Core from "../../modules/music-core";
import { peerTrashUris, resetPeerDeleted } from "../library/deleted-songs";
import { readJson, writeJson } from "../platform/storage";
import { deviceName } from "../server/session";
import { settings, updateSettings } from "../settings";
import { notify } from "../ui/toast-store";

/**
 * Peer sync on the phone: it and the person's other devices on the same
 * network keep one library with no server (crates/music-peer, through
 * music-core's `peer*` calls). The phone keeps every playlist, like and the
 * deleted list, and the songs of the playlists downloaded on it.
 *
 * It syncs while the app is open: Android stops apps in the background, so
 * changes made then are sent the next time the app comes to the front.
 */

/** As `music_peer::node::Status`. */
export interface PeerStatus {
    deviceId: string;
    deviceName: string;
    port: number;
    addresses: string[];
    enabled: boolean;
    devices: PeerDevice[];
    pairingCode: string | null;
    pairingExpiresInSecs: number | null;
    manualAddresses: string[];
    movedToServer: { serverId: string; host: string; at: string } | null;
}

export interface PeerDevice {
    id: string;
    name: string;
    thisDevice: boolean;
    online: boolean;
    lastSyncAt: string | null;
    error: string | null;
}

export interface PairableDevice {
    deviceId: string;
    name: string;
    address: string;
}

interface PeerSessionState {
    status: PeerStatus | null;
    pairable: PairableDevice[];
    busy: boolean;
    error: string | null;
}

export const usePeerSession = create<PeerSessionState>(() => ({
    status: null,
    pairable: [],
    busy: false,
    error: null,
}));

const set = usePeerSession.setState;

/** The phone's change log, for the peer store (see collections-store.ts). */
export const phonePeerLibrary: PeerLibrary = {
    run: command => Core.call("peerRun", { command }),
    document: () => Core.call("peerDocument"),
};

export function isPeerMode(): boolean {
    return settings().peer;
}

/** Whether another device of the library is reachable (to fetch songs from). */
export function peerOnline(status: PeerStatus | null = usePeerSession.getState().status): boolean {
    return !!status?.enabled && status.devices.some(device => !device.thisDevice && device.online);
}

let songBase: Promise<string> | null = null;

/** Where the player fetches a song the phone doesn't have: `<base>/<id>.<ext>`. */
export function peerSongBase(): Promise<string> {
    songBase ??= Core.call<string>("peerSongProxy").catch(error => {
        songBase = null;
        throw error;
    });
    return songBase;
}

const IDENTITY_KEY = "music-peer-identity";

/** This phone's key and certificate, made the first time. */
async function identity(): Promise<unknown> {
    const saved = await SecureStore.getItemAsync(IDENTITY_KEY);
    if (saved) return JSON.parse(saved) as unknown;

    const made = await Core.call<unknown>("peerNewIdentity");
    await SecureStore.setItemAsync(IDENTITY_KEY, JSON.stringify(made));
    return made;
}

let starting: Promise<PeerStatus> | null = null;
let listening = false;

/** Starts the phone's node (once) and listens to it. */
export function startPeerNode(): Promise<PeerStatus> {
    starting ??= (async () => {
        listenToNode();
        Core.setPeerDiscovery(AppState.currentState === "active");
        const status = await Core.call<PeerStatus>("peerStart", {
            identity: await identity(),
            deviceName: deviceName(),
        });
        set({ status });
        return status;
    })().catch(error => {
        starting = null;
        throw error;
    });

    return starting;
}

const changedListeners = new Set<() => void>();

/** Runs `listener` whenever the library changed on another device (or peer mode changed). */
export function onPeerLibraryChanged(listener: () => void): () => void {
    changedListeners.add(listener);
    return () => changedListeners.delete(listener);
}

function libraryChanged(): void {
    for (const listener of changedListeners) listener();
}

const filesListeners = new Set<(payload: unknown) => void>();

/** Runs `listener` when songs arrived from, or went to, another device. */
export function onPeerFiles(listener: (payload: unknown) => void): () => void {
    filesListeners.add(listener);
    return () => filesListeners.delete(listener);
}

function listenToNode(): void {
    if (listening) return;
    listening = true;

    Core.onPeer((name, payload) => {
        switch (name) {
            case "peer:status":
                void refreshPeerStatus();
                break;
            case "peer:changed":
                if (isPeerMode()) libraryChanged();
                break;
            case "peer:removed":
                if (isPeerMode()) {
                    void leavePeerSync().then(() =>
                        notify("Another device removed this phone from the library. It keeps its playlists and songs."),
                    );
                }
                break;
            case "peer:paired":
                notify("A device joined this library");
                break;
            case "peer:moved":
                void refreshPeerStatus().then(() => {
                    const moved = usePeerSession.getState().status?.movedToServer;
                    if (moved) notify(`This library moved to a server (${moved.host}). Open Settings › Sync devices to join it.`);
                });
                break;
            case "peer:files":
                for (const listener of filesListeners) listener(payload);
                break;
        }
    });

    // Find devices and sync while the app is open; let Android sleep otherwise.
    AppState.addEventListener("change", state => {
        const active = state === "active";
        Core.setPeerDiscovery(active && isPeerMode());
        if (active) syncPeersNow();
    });
}

export async function refreshPeerStatus(): Promise<void> {
    try {
        set({ status: await Core.call<PeerStatus>("peerStatus") });
    } catch {
        // Not started yet.
    }
}

/** At launch: picks peer sync up where it was. */
export function resumePeerSync(): void {
    if (!isPeerMode()) return;

    void startPeerNode()
        .then(status => {
            if (!status.enabled) updateSettings({ peer: false });
            // Either way the library needs a look: the folder's songs to
            // share, the others' to show (or none, if it stopped).
            libraryChanged();
        })
        .catch(error => set({ error: `Couldn't start syncing with other devices: ${error}` }));
}

export function syncPeersNow(): void {
    if (isPeerMode()) void Core.call("peerSyncNow").catch(() => {});
}

const DELETED_SONGS_KEY = "music-deleted-songs";

interface LocalDocument {
    playlists?: unknown[];
    likedTracks?: unknown[];
}

/** The phone's own playlists, likes and deleted songs, to start or join a library with. */
async function localSeed(): Promise<unknown> {
    const raw = await Core.call<string | null>("readUserLibrary");
    const document: LocalDocument = raw ? (JSON.parse(raw) as LocalDocument) : {};
    // Where a song sits in Android's trash is this phone's business.
    const deletedSongs = readJson<Record<string, unknown>[]>(DELETED_SONGS_KEY, []).map(({ trashUri: _, ...song }) => song);

    return {
        playlists: document.playlists ?? [],
        likedTracks: document.likedTracks ?? [],
        deletedSongs,
    };
}

async function busy<T>(action: () => Promise<T>): Promise<T | null> {
    set({ busy: true, error: null });
    try {
        return await action();
    } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) });
        return null;
    } finally {
        set({ busy: false });
    }
}

function enterPeerMode(): void {
    resetPeerDeleted();
    updateSettings({ peer: true });
    Core.setPeerDiscovery(true);
    libraryChanged();
}

export async function startPeerSync(): Promise<boolean> {
    if (settings().server) {
        set({ error: "This phone uses a server. Leave it first to sync with devices directly." });
        return false;
    }

    const done = await busy(async () => {
        await startPeerNode();
        set({ status: await Core.call<PeerStatus>("peerCreate", { seed: await localSeed() }) });
        enterPeerMode();
        return true;
    });
    return done ?? false;
}

export async function joinPeerLibrary(address: string, code: string): Promise<boolean> {
    if (settings().server) {
        set({ error: "This phone uses a server. Leave it first to sync with devices directly." });
        return false;
    }

    const done = await busy(async () => {
        await startPeerNode();
        set({ status: await Core.call<PeerStatus>("peerJoin", { address, code, seed: await localSeed() }) });
        enterPeerMode();
        notify("Joined. Playlists are syncing.");
        return true;
    });
    return done ?? false;
}

/** Stops syncing; the phone keeps the library as it is now, as its own. */
export async function leavePeerSync(): Promise<boolean> {
    const done = await busy(async () => {
        const document = await Core.call<{ playlists: unknown[]; likedTracks: unknown[]; deletedSongs: unknown[] }>(
            "peerDocument",
        ).catch(() => null);

        if (document) {
            await Core.call("writeUserLibrary", {
                contents: JSON.stringify({
                    version: 1,
                    userId: "local",
                    playlists: document.playlists,
                    likedTracks: document.likedTracks,
                }),
            });
            // The phone's own list again, with where its copies sit in the trash.
            const uris = peerTrashUris();
            writeJson(
                DELETED_SONGS_KEY,
                (document.deletedSongs as { id: string }[]).map(song =>
                    uris[song.id] ? { ...song, inTrash: true, trashUri: uris[song.id] } : { ...song, inTrash: false },
                ),
            );
        }
        resetPeerDeleted();

        set({ status: await Core.call<PeerStatus>("peerLeave") });
        updateSettings({ peer: false });
        Core.setPeerDiscovery(false);
        libraryChanged();
        return true;
    });
    return done ?? false;
}

export async function openPairing(): Promise<void> {
    await busy(async () => set({ status: await Core.call<PeerStatus>("peerOpenPairing") }));
}

export async function closePairing(): Promise<void> {
    await Core.call("peerClosePairing").catch(() => {});
    await refreshPeerStatus();
}

export async function removePeerDevice(deviceId: string): Promise<void> {
    await busy(async () => set({ status: await Core.call<PeerStatus>("peerRemoveDevice", { deviceId }) }));
}

export async function renamePeerDevice(name: string): Promise<void> {
    await busy(async () => set({ status: await Core.call<PeerStatus>("peerRename", { name }) }));
}

export async function addPeerAddress(address: string): Promise<boolean> {
    const done = await busy(async () => {
        set({ status: await Core.call<PeerStatus>("peerAddAddress", { address }) });
        return true;
    });
    return done ?? false;
}

export async function removePeerAddress(address: string): Promise<void> {
    await busy(async () => set({ status: await Core.call<PeerStatus>("peerRemoveAddress", { address }) }));
}

/** Lists devices showing a code, every 2 s, until the returned function is called. */
export function watchPairableDevices(): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
        if (stopped) return;
        try {
            await startPeerNode();
            // Stopped while the node was starting: discovery stays off.
            if (stopped) return;
            Core.setPeerDiscovery(true);
            const pairable = await Core.call<PairableDevice[]>("peerPairable");
            if (!stopped) set({ pairable });
        } catch {
            // Try again next time.
        }
        if (!stopped) timer = setTimeout(() => void poll(), 2000);
    };

    void poll();

    return () => {
        stopped = true;
        clearTimeout(timer);
        if (!isPeerMode()) Core.setPeerDiscovery(false);
    };
}
