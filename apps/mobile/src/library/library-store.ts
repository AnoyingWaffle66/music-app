import { File, Paths } from "expo-file-system";
import { create } from "zustand";
import { ApiError } from "@music/api-client";
import type { Track } from "@music/shared-types";
import { settings } from "../settings";
import { describeServerError, serverClient } from "../server/session";

/**
 * The server's songs: fresh when connected, else the copy saved last time,
 * so the library can be browsed (and downloaded songs played) offline.
 */

interface LibraryState {
    tracks: Track[];
    byId: Map<string, Track>;
    status: "idle" | "loading" | "ready" | "error";
    /** Showing the saved copy: the server can't be reached. */
    offline: boolean;
    error: string | null;
}

export const useLibrary = create<LibraryState>(() => ({
    tracks: [],
    byId: new Map(),
    status: "idle",
    offline: false,
    error: null,
}));

function savedCopy(serverId: string): File {
    return new File(Paths.document, `library-${serverId.replace(/[^A-Za-z0-9-]/g, "_")}.json`);
}

function show(tracks: Track[], offline: boolean): void {
    useLibrary.setState({
        tracks,
        byId: new Map(tracks.map(track => [track.id, track])),
        status: "ready",
        offline,
        error: null,
    });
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

export function refreshLibrary(): Promise<void> {
    const server = settings().server;
    if (!server) return Promise.resolve();

    loading ??= (async () => {
        if (useLibrary.getState().status === "idle") useLibrary.setState({ status: "loading" });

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
    })().finally(() => {
        loading = null;
    });

    return loading;
}

export function forgetLibrary(): void {
    useLibrary.setState({
        tracks: [],
        byId: new Map(),
        status: "idle",
        offline: false,
        error: null,
    });
}
