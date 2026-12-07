import { File, Paths } from "expo-file-system";
import { create } from "zustand";
import { ApiError } from "@music/api-client";
import type { Track } from "@music/shared-types";
import * as Core from "../../modules/music-core";
import { isPeerMode } from "../peer/peer-session";
import { settings } from "../settings";
import { describeServerError, serverClient } from "../server/session";
import { dropReturnedSongs } from "./deleted-songs";
import { scanFolder } from "./folder";

/**
 * The songs, as on the desktop:
 *
 * - without a server, the phone's music folder (see folder.ts);
 * - with one, the server's songs (fresh when connected, else the copy saved
 *   last time, so the library can be browsed and kept songs played offline)
 *   plus the folder's songs the server doesn't have yet;
 * - syncing with devices directly, the folder's songs plus the other
 *   devices' (the copy saved last time while none can be reached).
 */

interface LibraryState {
    tracks: Track[];
    byId: Map<string, Track>;
    status: "idle" | "loading" | "ready" | "error";
    /** "folder": the phone's own; "server": the server's (and the folder's). */
    source: "folder" | "server";
    /** Showing the saved copy: the server can't be reached. */
    offline: boolean;
    error: string | null;
}

export const useLibrary = create<LibraryState>(() => ({
    tracks: [],
    byId: new Map(),
    status: "idle",
    source: settings().server ? "server" : "folder",
    offline: false,
    error: null,
}));

/** The folder's songs from the last scan, kept to merge with the server's. */
let folderTracks: Track[] = [];
/** The server's songs last shown, kept to merge with a rescan. */
let serverTracks: Track[] = [];
/** Peer mode: the other devices' songs this phone doesn't have. */
let peerTracks: Track[] = [];

const peerCopy = new File(Paths.document, "library-peer.json");

/** The server's songs, then the folder's that the server lacks. */
function merged(server: Track[], folder: Track[]): Track[] {
    const onServer = new Set(server.map(track => track.id));
    return [...server, ...folder.filter(track => !onServer.has(track.id))];
}

function savedCopy(serverId: string): File {
    return new File(Paths.document, `library-${serverId.replace(/[^A-Za-z0-9-]/g, "_")}.json`);
}

function show(tracks: Track[], offline: boolean): void {
    const server = settings().server !== null;
    if (server) serverTracks = tracks;
    const all = server ? merged(tracks, folderTracks) : isPeerMode() ? merged(tracks, peerTracks) : tracks;
    useLibrary.setState({
        tracks: all,
        byId: new Map(all.map(track => [track.id, track])),
        status: "ready",
        source: server ? "server" : "folder",
        offline,
        error: null,
    });
}

/** Scans the music folder; failures are logged (the server's songs still show). */
async function scanQuietly(): Promise<Track[]> {
    try {
        folderTracks = await scanFolder();
        dropReturnedSongs(new Set(folderTracks.map(track => track.id)));
    } catch (error) {
        console.warn(`Couldn't scan the music folder: ${error}`);
    }
    return folderTracks;
}

/** Shows the saved copy straight away (before the connection is up). */
export function loadSavedLibrary(): void {
    const server = settings().server;
    if (!server || useLibrary.getState().tracks.length > 0) return;

    try {
        const file = savedCopy(server.serverId);
        if (file.exists) show(JSON.parse(file.textSync()) as Track[], true);
    } catch {
        // No usable copy: wait for the server.
    }
}

let loading: Promise<void> | null = null;

/** Scans the music folder: the whole library without a server. */
function refreshFolder(): Promise<void> {
    return (async () => {
        if (useLibrary.getState().status === "idle") useLibrary.setState({ status: "loading" });
        try {
            const tracks = await scanFolder();
            folderTracks = tracks;
            dropReturnedSongs(new Set(tracks.map(track => track.id)));
            if (isPeerMode()) await shareWithPeers(tracks);
            show(tracks, false);
        } catch (error) {
            useLibrary.setState({ status: "error", error: String(error instanceof Error ? error.message : error) });
        }
    })();
}

/**
 * Scans the music folder now, after any load already running (which may
 * have started before the folder was chosen), so what follows sees every
 * song in it.
 */
export async function scanFolderNow(): Promise<void> {
    await loading;
    await rescanFolder();
}

/** Rescans the music folder only (after a download into it, say). */
export async function rescanFolder(): Promise<void> {
    if (!settings().server) return refreshLibrary();
    await scanQuietly();
    const state = useLibrary.getState();
    if (state.status === "ready") show(serverTracks, state.offline);
}

export function refreshLibrary(): Promise<void> {
    const server = settings().server;

    loading ??= (!server ? refreshFolder() : (async () => {
        if (useLibrary.getState().status === "idle") useLibrary.setState({ status: "loading" });
        await scanQuietly();

        try {
            const { tracks } = await (await serverClient()).library();
            show(tracks, false);
            try {
                savedCopy(server.serverId).write(JSON.stringify(tracks));
            } catch (error) {
                console.warn(`Couldn't save the library for offline use: ${error}`);
            }
        } catch (error) {
            if (error instanceof ApiError && error.kind === "network") {
                loadSavedLibrary();
                useLibrary.setState(state => ({
                    offline: true,
                    status: state.tracks.length > 0 ? "ready" : "error",
                    error: describeServerError(error),
                }));
            } else {
                useLibrary.setState({
                    status: "error",
                    error: describeServerError(error),
                });
            }
        }
    })()).finally(() => {
        loading = null;
    });

    return loading;
}

/**
 * Peer mode: tells the node the folder's songs (it serves them to the other
 * devices) and picks up theirs.
 */
async function shareWithPeers(tracks: Track[]): Promise<void> {
    const folder = settings().musicFolder;
    try {
        if (folder) await Core.call("peerSetSongs", { root: folder, tracks });
    } catch {
        // The node isn't up yet: shared on the next scan.
    }
    await loadPeerSongs(false);
}

/**
 * Peer mode: the other devices' songs, as they last listed them (kept for
 * when none is reachable). `show`: put them on screen now.
 */
export async function loadPeerSongs(show_ = true): Promise<void> {
    if (!isPeerMode()) {
        peerTracks = [];
        return;
    }

    try {
        const songs = await Core.call<Track[]>("peerRemoteSongs");
        if (songs.length > 0 || peerTracks.length === 0) {
            peerTracks = songs;
            peerCopy.write(JSON.stringify(songs));
        }
    } catch {
        // The node isn't up: the saved copy, if any.
    }

    if (peerTracks.length === 0 && peerCopy.exists) {
        try {
            peerTracks = JSON.parse(peerCopy.textSync()) as Track[];
        } catch {
            peerTracks = [];
        }
    }

    // The folder may have the song now.
    const inFolder = new Set(folderTracks.map(track => track.id));
    peerTracks = peerTracks.filter(track => !inFolder.has(track.id));

    if (show_ && useLibrary.getState().status === "ready" && !settings().server) show(folderTracks, false);
}

/** Peer mode: shares the folder's songs again and shows the others' (the node just started, or the library changed). */
export async function syncPeerSongs(): Promise<void> {
    if (!isPeerMode()) return;
    await shareWithPeers(folderTracks);
    if (useLibrary.getState().status === "ready" && !settings().server) show(folderTracks, false);
}

/** Forgets the other devices' songs (peer sync stopped). */
export function forgetPeerSongs(): void {
    peerTracks = [];
    if (peerCopy.exists) peerCopy.delete();
    if (useLibrary.getState().status === "ready" && !settings().server) show(folderTracks, false);
}

/** Forgets the server's songs (it was left): the folder's own are next. */
export function forgetLibrary(): void {
    serverTracks = [];
    useLibrary.setState({
        tracks: [],
        byId: new Map(),
        status: "idle",
        source: settings().server ? "server" : "folder",
        offline: false,
        error: null,
    });
}
