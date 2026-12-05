import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import type { Track } from "@music/shared-types";
import { loadSettings, mergeSettings } from "../settings";
import { useLibraryStore } from "../stores/library-store";
import { refreshCollectionsQuietly, switchCollectionsToCurrentMode } from "../stores/collections-store";
import {
    peerHandledIds,
    refreshDeletedSongs,
    savePeerHandledIds,
    switchDeletedSongsToCurrentMode,
    useDeletedSongsStore,
} from "../stores/deleted-songs-store";
import { trashDeletedElsewhere } from "../track-edit-actions";
import { notify } from "../stores/ui-store";
import { LOCAL_USER_ID, userLibraryFile } from "../user-library/session";

/**
 * Peer sync: this device and the person's other devices on the same
 * network keep one library (playlists, likes, deleted songs and the songs
 * themselves) with no server. The native side (src-tauri/src/peer.rs) runs
 * the node; this keeps its status for Settings and reacts to its events.
 *
 * Peer sync and a server are never on together: moving to a server is a
 * one-way step (see move-to-server.ts).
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

/** A device nearby showing a pairing code. */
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
    /** Songs coming from the other devices: how many of how many. */
    receiving: { done: number; total: number } | null;
    /** Windows Firewall, for Settings; null elsewhere or until checked. */
    firewall: FirewallStatus | null;
    /** Waiting on Windows' admin prompt. */
    allowingFirewall: boolean;
}

/** As `firewall::FirewallStatus` (src-tauri/src/firewall.rs). */
export interface FirewallStatus {
    blocked: boolean;
    publicNetwork: boolean;
}

export const usePeerSession = create<PeerSessionState>(() => ({
    status: null,
    pairable: [],
    busy: false,
    error: null,
    receiving: null,
    firewall: null,
    allowingFirewall: false,
}));

const set = usePeerSession.setState;

/** Looks whether Windows Firewall keeps the other devices out (nothing to look at elsewhere). */
export async function checkFirewall(): Promise<void> {
    try {
        set({ firewall: await invoke<FirewallStatus | null>("peer_firewall_status") });
    } catch (error) {
        console.warn(`Couldn't check the firewall: ${error}`);
    }
}

/** Lets the other devices in (Windows asks for admin rights first). */
export async function allowThroughFirewall(): Promise<boolean> {
    set({ allowingFirewall: true, error: null });
    try {
        await invoke("peer_firewall_allow");
        await checkFirewall();
        syncPeersNow();
        return true;
    } catch (error) {
        set({ error: String(error) });
        return false;
    } finally {
        set({ allowingFirewall: false });
    }
}

export function isPeerMode(): boolean {
    return loadSettings().peer;
}

let starting: Promise<PeerStatus> | null = null;
let listening = false;

/** Starts this device's node (once) and listens to it. */
export function startPeerNode(): Promise<PeerStatus> {
    starting ??= (async () => {
        listenToNode();
        const name = await invoke<string>("default_device_name").catch(() => "Desktop");
        const status = await invoke<PeerStatus>("peer_start", { deviceName: name });
        set({ status });
        return status;
    })().catch(error => {
        starting = null;
        throw error;
    });

    return starting;
}

function listenToNode(): void {
    if (listening) return;
    listening = true;

    void listen("peer:status", () => void refreshPeerStatus());
    void listen("peer:changed", () => void onLibraryChanged());
    void listen("peer:removed", () => void onRemoved());
    void listen("peer:paired", () => notify("A device joined this library"));
    void listen("peer:moved", () => void onMoved());
    void listen<FilesEvent>("peer:files", event => void onFiles(event.payload));

    // The node serves this computer's songs and pulls the others' into the
    // music folder: keep it told what's there and where the folder is.
    useLibraryStore.subscribe((state, previous) => {
        if (state.tracks !== previous.tracks || state.musicFolder !== previous.musicFolder) shareSongsSoon();
    });

    // A song deleted on another device: once the list says so, trash the copy here.
    useDeletedSongsStore.subscribe((state, previous) => {
        if (state.source === "peer" && state.songs !== previous.songs) void trashSongsDeletedElsewhere();
    });
}

type FilesEvent =
    | { kind: "inventory" }
    | { kind: "progress"; done: number; total: number }
    | { kind: "received"; paths: string[]; total: number };

async function onFiles(event: FilesEvent): Promise<void> {
    if (event.kind === "progress") {
        set({ receiving: { done: event.done, total: event.total } });
        return;
    }
    if (event.kind !== "received") return;

    set({ receiving: null });
    if (event.paths.length === 0) return;

    try {
        const tracks = await invoke<Track[]>("peer_tracks", { paths: event.paths });
        useLibraryStore.getState().addTracks(tracks);
        notify(tracks.length === 1 ? `“${tracks[0].title}” came from another device` : `${tracks.length} songs came from your other devices`);
    } catch (error) {
        console.error(`Couldn't add the songs from other devices: ${error}`);
    }
}

let shareTimer: ReturnType<typeof setTimeout> | undefined;

/** Tells the node this computer's songs and music folder, once things settle. */
function shareSongsSoon(): void {
    clearTimeout(shareTimer);
    shareTimer = setTimeout(() => void shareSongs(), 1000);
}

async function shareSongs(): Promise<void> {
    if (!isPeerMode()) return;
    const { musicFolder, source, status } = useLibraryStore.getState();
    if (source !== "local" || status !== "ready" || !musicFolder) return;

    await trashSongsDeletedElsewhere();
    const { tracks } = useLibraryStore.getState();

    try {
        await invoke("peer_set_songs", { root: musicFolder, tracks });
        await invoke("peer_set_pull_folder", { folder: musicFolder });
    } catch (error) {
        console.warn(`Couldn't share this computer's songs with the other devices: ${error}`);
    }
}

const changedListeners = new Set<() => void>();

/** Runs `listener` whenever another device changed the library. */
export function onPeerLibraryChanged(listener: () => void): () => void {
    changedListeners.add(listener);
    return () => changedListeners.delete(listener);
}

async function onLibraryChanged(): Promise<void> {
    if (!isPeerMode()) return;
    await Promise.all([refreshCollectionsQuietly(), refreshDeletedSongs()]);
    await trashSongsDeletedElsewhere();
    for (const listener of changedListeners) listener();
}

let trashing = false;

/**
 * Songs another device deleted go to this computer's Recycle Bin too (the
 * deleted list says which; each song is dealt with once, so one put back
 * from the Recycle Bin by hand stays).
 */
async function trashSongsDeletedElsewhere(): Promise<void> {
    const { source, status } = useLibraryStore.getState();
    if (trashing || !isPeerMode() || source !== "local" || status !== "ready") return;
    if (useDeletedSongsStore.getState().source !== "peer") return;

    trashing = true;
    try {
        const { songs } = useDeletedSongsStore.getState();
        const handled = peerHandledIds();
        const { byId } = useLibraryStore.getState();
        const here = songs.flatMap(song => {
            const track = handled.has(song.id) ? undefined : byId.get(song.id);
            return track ? [track] : [];
        });

        const removed = await trashDeletedElsewhere(here);

        // Keep only ids still on the list: a restored song is fair game again.
        const next = new Set(songs.map(song => song.id));
        savePeerHandledIds(next);

        if (removed.length > 0) {
            notify(removed.length === 1 ? "A song deleted on another device was moved to the Recycle Bin" : `${removed.length} songs deleted on other devices were moved to the Recycle Bin`);
        }
    } finally {
        trashing = false;
    }
}

async function onRemoved(): Promise<void> {
    if (loadSettings().peerMoved) return finishMove();
    if (!isPeerMode()) return;
    await leavePeerSync();
    notify("Another device removed this one from the library. It keeps its playlists and songs.");
}

const movedListeners = new Set<() => void>();

/** Runs `listener` when another device moved the library to a server. */
export function onPeerLibraryMoved(listener: () => void): () => void {
    movedListeners.add(listener);
    return () => movedListeners.delete(listener);
}

async function onMoved(): Promise<void> {
    await refreshPeerStatus();
    for (const listener of movedListeners) listener();
}

export async function refreshPeerStatus(): Promise<void> {
    try {
        const status = await invoke<PeerStatus>("peer_status");
        set({ status });
        if (loadSettings().peerMoved) void finishMoveWhenAllHeard(status);
    } catch {
        // Not started yet.
    }
}

/**
 * After a move to the server, this device keeps answering the others so
 * each learns of it (even one that was off at the time). Once every one has
 * synced since, it stops for good.
 */
async function finishMoveWhenAllHeard(status: PeerStatus): Promise<void> {
    const moved = status.movedToServer;
    const others = status.devices.filter(device => !device.thisDevice);
    const allHeard =
        !status.enabled ||
        !moved ||
        others.every(device => device.lastSyncAt !== null && Date.parse(device.lastSyncAt) >= Date.parse(moved.at));

    if (allHeard) await finishMove();
}

let movedTimer: ReturnType<typeof setInterval> | undefined;

/** While moved: looks every minute whether all the devices have heard. */
export function watchMove(): void {
    clearInterval(movedTimer);
    movedTimer = setInterval(() => void refreshPeerStatus(), 60_000);
}

/**
 * Stops answering the other devices after a move to the server: all of
 * them heard, the person said so, or the server was removed (then peer sync
 * can start afresh). Tried again at the next launch if it fails.
 */
export async function finishMove(): Promise<void> {
    if (!loadSettings().peerMoved) return;
    clearInterval(movedTimer);
    try {
        await startPeerNode();
        await invoke("peer_set_pull_folder", { folder: null }).catch(() => {});
        set({ status: await invoke<PeerStatus>("peer_leave"), receiving: null });
        mergeSettings({ peerMoved: false });
    } catch (error) {
        console.warn(`Couldn't stop peer sync after the move: ${error}`);
    }
}

/** At launch: picks peer sync up where it was. */
export function resumePeerSync(): void {
    if (loadSettings().peerMoved) {
        // The server was removed before the old library was closed: close it.
        if (!loadSettings().server) {
            void finishMove();
            return;
        }
        // Moved to the server; still telling the devices that were away.
        watchMove();
        void startPeerNode()
            .then(status => finishMoveWhenAllHeard(status))
            .catch(() => {});
        return;
    }
    if (!isPeerMode()) return;

    void startPeerNode()
        .then(status => {
            // The logs were lost (or removed by hand): back to this device's own library.
            if (!status.enabled) {
                mergeSettings({ peer: false });
                void switchCollectionsToCurrentMode();
                void switchDeletedSongsToCurrentMode();
                return;
            }
            shareSongsSoon();
        })
        .catch(error => {
            console.error(`Couldn't start syncing with other devices: ${error}`);
            set({ error: `Couldn't start syncing with other devices: ${error}` });
        });
}

/** Asks the other devices for changes now (the window came to the front). */
export function syncPeersNow(): void {
    if (isPeerMode()) void invoke("peer_sync_now").catch(() => {});
}

const DELETED_SONGS_KEY = "music-deleted-songs";

/** This device's own playlists, likes and deleted songs, to start or join a library with. */
async function localSeed(): Promise<unknown> {
    const raw = await userLibraryFile.read(LOCAL_USER_ID);
    const document = raw ? (JSON.parse(raw) as { playlists?: unknown[]; likedTracks?: unknown[] }) : {};

    let deletedSongs: unknown[] = [];
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(DELETED_SONGS_KEY) ?? "[]");
        if (Array.isArray(stored)) deletedSongs = stored;
    } catch {
        // Unreadable: start without.
    }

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
        set({ error: String(error) });
        return null;
    } finally {
        set({ busy: false });
    }
}

async function enterPeerMode(): Promise<void> {
    mergeSettings({ peer: true });
    savePeerHandledIds(new Set());
    await refreshPeerStatus();
    await Promise.all([switchCollectionsToCurrentMode(), switchDeletedSongsToCurrentMode()]);
    shareSongsSoon();
    for (const listener of changedListeners) listener();
}

/** Starts a library on this device, for others to join. */
export async function startPeerSync(): Promise<boolean> {
    if (loadSettings().server) {
        set({ error: "This device uses a server. Remove it first to sync with devices directly." });
        return false;
    }

    const done = await busy(async () => {
        await startPeerNode();
        set({ status: await invoke<PeerStatus>("peer_create", { seed: await localSeed() }) });
        await enterPeerMode();
        return true;
    });
    return done ?? false;
}

/** Joins the library of the device at `address`, with the code it shows. */
export async function joinPeerLibrary(address: string, code: string): Promise<boolean> {
    if (loadSettings().server) {
        set({ error: "This device uses a server. Remove it first to sync with devices directly." });
        return false;
    }

    const done = await busy(async () => {
        await startPeerNode();
        set({ status: await invoke<PeerStatus>("peer_join", { address, code, seed: await localSeed() }) });
        await enterPeerMode();
        notify("Joined. Playlists and songs are syncing.");
        return true;
    });
    return done ?? false;
}

/**
 * Stops syncing. This device keeps the library as it is now, as its own
 * (the same as before peer sync: one document and the deleted list).
 */
export interface PeerDocument {
    playlists: unknown[];
    likedTracks: unknown[];
    deletedSongs: object[];
}

/** Makes the shared library this device's own: one document and the deleted list. */
export async function keepPeerLibraryHere(document: PeerDocument): Promise<void> {
    await userLibraryFile.write(
        LOCAL_USER_ID,
        JSON.stringify(
            { version: 1, userId: LOCAL_USER_ID, playlists: document.playlists, likedTracks: document.likedTracks },
            null,
            2,
        ),
    );
    localStorage.setItem(DELETED_SONGS_KEY, JSON.stringify(document.deletedSongs));
}

export async function leavePeerSync(): Promise<boolean> {
    const done = await busy(async () => {
        const document = await invoke<PeerDocument>("peer_document").catch(() => null);
        if (document) await keepPeerLibraryHere(document);

        await invoke("peer_set_pull_folder", { folder: null }).catch(() => {});
        set({ status: await invoke<PeerStatus>("peer_leave"), receiving: null });
        mergeSettings({ peer: false });
        savePeerHandledIds(new Set());
        await Promise.all([switchCollectionsToCurrentMode(), switchDeletedSongsToCurrentMode()]);
        for (const listener of changedListeners) listener();
        return true;
    });
    return done ?? false;
}

export async function openPairing(): Promise<void> {
    await busy(async () => set({ status: await invoke<PeerStatus>("peer_open_pairing") }));
}

export async function closePairing(): Promise<void> {
    await invoke("peer_close_pairing").catch(() => {});
    await refreshPeerStatus();
}

export async function removePeerDevice(deviceId: string): Promise<void> {
    await busy(async () => set({ status: await invoke<PeerStatus>("peer_remove_device", { deviceId }) }));
}

export async function renamePeerDevice(name: string): Promise<boolean> {
    const done = await busy(async () => {
        set({ status: await invoke<PeerStatus>("peer_rename", { name }) });
        return true;
    });
    return done ?? false;
}

export async function addPeerAddress(address: string): Promise<boolean> {
    const done = await busy(async () => {
        set({ status: await invoke<PeerStatus>("peer_add_address", { address }) });
        return true;
    });
    return done ?? false;
}

export async function removePeerAddress(address: string): Promise<void> {
    await busy(async () => set({ status: await invoke<PeerStatus>("peer_remove_address", { address }) }));
}

/** Looks for devices showing a code while `active`; returns a stop function. */
export function watchPairableDevices(): () => void {
    let stopped = false;

    const poll = async () => {
        if (stopped) return;
        try {
            await startPeerNode();
            set({ pairable: await invoke<PairableDevice[]>("peer_pairable") });
        } catch {
            // Try again next time.
        }
        if (!stopped) timer = setTimeout(poll, 2000);
    };

    let timer = setTimeout(poll, 0);

    return () => {
        stopped = true;
        clearTimeout(timer);
    };
}
