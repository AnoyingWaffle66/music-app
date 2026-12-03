import { create } from "zustand";
import type { OnlineTrack, SpotifyTrack } from "@music/shared-types";
import { describeServerError, serverClient } from "../server/session";
import { notify } from "../ui/toast-store";

/**
 * The server's Spotify import queue, mirrored: the server reads the chosen
 * playlists, matches each missing song online and downloads it; this phone
 * shows the progress (kept current by `spotifyImport` events) and sends
 * the user's choices back. Same shapes as the desktop's import store.
 */

export type ImportStatus = "pending" | "matching" | "downloading" | "unmatched" | "cancelled" | "done";

export interface ImportItem {
    spotify: SpotifyTrack;
    status: ImportStatus;
    online: OnlineTrack | null;
    error: string | null;
}

interface ImportState {
    /** By Spotify track id. */
    items: Record<string, ImportItem>;
    /** The playlist being read from Spotify right now. */
    fetching: string | null;
    loaded: boolean;
}

export const useImports = create<ImportState>(() => ({ items: {}, fetching: null, loaded: false }));

export async function loadImports(): Promise<void> {
    try {
        const state = await (await serverClient()).importState();
        const items: Record<string, ImportItem> = {};
        for (const raw of state.items as ImportItem[]) items[raw.spotify.spotifyId] = raw;
        useImports.setState({ items, fetching: state.fetching, loaded: true });
    } catch {
        // Offline: keep what's shown.
    }
}

/** A `spotifyImport` event from the server. */
export function applyImportEvent(payload: { item?: ImportItem; removed?: string[]; fetching?: string | null }): void {
    if (payload.item) {
        const item = payload.item;
        useImports.setState(state => ({ items: { ...state.items, [item.spotify.spotifyId]: item } }));
    }
    if (payload.removed) {
        const removed = new Set(payload.removed);
        useImports.setState(state => ({
            items: Object.fromEntries(Object.entries(state.items).filter(([id]) => !removed.has(id))),
        }));
    }
    if ("fetching" in payload) useImports.setState({ fetching: payload.fetching ?? null });
}

/** Runs a queue action on the server; the events that follow update the list. */
async function onServer(what: string, action: (client: Awaited<ReturnType<typeof serverClient>>) => Promise<unknown>): Promise<void> {
    try {
        await action(await serverClient());
    } catch (error) {
        notify(`Couldn't ${what}: ${describeServerError(error)}`);
    }
}

export const retryItem = (id: string) => onServer("retry", client => client.retryImportItem(id));
export const skipItem = (id: string) => onServer("skip it", client => client.skipImportItem(id));
export const clearFinished = () => onServer("clear the list", client => client.clearFinishedImports());
export const cancelAll = () => onServer("cancel", client => client.cancelAllImports());

export function forgetImports(): void {
    useImports.setState({ items: {}, fetching: null, loaded: false });
}
