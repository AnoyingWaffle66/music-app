import { File, Paths } from "expo-file-system";
import { create } from "zustand";
import { emptyLibrary, mergeLibraries } from "@music/library";
import { ApiError } from "@music/api-client";
import type { LibraryData, Track } from "@music/shared-types";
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
 *   plus the folder's songs the server doesn't have yet.
 */

interface LibraryState {
    tracks: Track[];
    catalog: LibraryData;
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
    catalog: emptyLibrary,
    byId: new Map(),
    status: "idle",
    source: settings().server ? "server" : "folder",
    offline: false,
    error: null,
}));

let folderCatalog = emptyLibrary;
let serverCatalog = emptyLibrary;

function savedCopy(serverId: string): File {
    return new File(Paths.document, `library-${serverId.replace(/[^A-Za-z0-9-]/g, "_")}.json`);
}

function show(data: LibraryData, offline: boolean): void {
    const server = settings().server !== null;
    if (server) serverCatalog = data;
    const catalog = server ? mergeLibraries(data, folderCatalog) : data;
    useLibrary.setState({
        tracks: catalog.tracks,
        catalog,
        byId: new Map(catalog.tracks.map(track => [track.id, track])),
        status: "ready",
        source: server ? "server" : "folder",
        offline,
        error: null,
    });
}

/** Scans the music folder; failures are logged (the server's songs still show). */
async function scanQuietly(): Promise<void> {
    try {
        folderCatalog = await scanFolder();
        dropReturnedSongs(new Set(folderCatalog.tracks.map(track => track.id)));
    } catch (error) {
        console.warn(`Couldn't scan the music folder: ${error}`);
    }
}

/** Shows the saved copy straight away (before the connection is up). */
export function loadSavedLibrary(): void {
    const server = settings().server;
    if (!server || useLibrary.getState().tracks.length > 0) return;

    try {
        const file = savedCopy(server.serverId);
        if (file.exists) {
            const catalog = JSON.parse(file.textSync()) as LibraryData;
            if (Array.isArray(catalog?.tracks)) show(catalog, true);
        }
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
            const catalog = await scanFolder();
            dropReturnedSongs(new Set(catalog.tracks.map(track => track.id)));
            show(catalog, false);
        } catch (error) {
            useLibrary.setState({ status: "error", error: String(error instanceof Error ? error.message : error) });
        }
    })();
}

/** Rescans the music folder only (after a download into it, say). */
export async function rescanFolder(): Promise<void> {
    if (!settings().server) return refreshLibrary();
    await scanQuietly();
    const state = useLibrary.getState();
    if (state.status === "ready") show(serverCatalog, state.offline);
}

export function refreshLibrary(): Promise<void> {
    const server = settings().server;

    loading ??= (!server ? refreshFolder() : (async () => {
        if (useLibrary.getState().status === "idle") useLibrary.setState({ status: "loading" });
        await scanQuietly();

        try {
            const catalog = await (await serverClient()).library();
            show(catalog, false);
            try {
                savedCopy(server.serverId).write(JSON.stringify(catalog));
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

/** Forgets the server's songs (it was left): the folder's own are next. */
export function forgetLibrary(): void {
    serverCatalog = emptyLibrary;
    useLibrary.setState({
        tracks: [],
        catalog: emptyLibrary,
        byId: new Map(),
        status: "idle",
        source: settings().server ? "server" : "folder",
        offline: false,
        error: null,
    });
}
