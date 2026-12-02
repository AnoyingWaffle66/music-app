import { create } from "zustand";
import type { Play } from "@music/api-client";
import { describeServerError, serverClient } from "./server-session";

/** Listens to show on the Recently played page. */
const HISTORY_PAGE = 200;
/** Plays come in one by one; reload at most this often. */
const RELOAD_DELAY_MS = 2000;

interface HistoryState {
    plays: Play[];
    status: "idle" | "loading" | "ready" | "error";
    error: string | null;
}

/** The server's listening history, newest first (server mode). */
export const useHistoryStore = create<HistoryState>(() => ({ plays: [], status: "idle", error: null }));

export async function loadHistory(): Promise<void> {
    if (useHistoryStore.getState().status === "idle") useHistoryStore.setState({ status: "loading" });

    try {
        const plays = await (await serverClient()).history(HISTORY_PAGE);
        useHistoryStore.setState({ plays, status: "ready", error: null });
    } catch (error) {
        useHistoryStore.setState({ status: "error", error: describeServerError(error) });
    }
}

let reload: ReturnType<typeof setTimeout> | null = null;

/** A `history` event: reloads if the history has been looked at. */
export function refreshHistory(): void {
    if (useHistoryStore.getState().status === "idle" || reload) return;

    reload = setTimeout(() => {
        reload = null;
        void loadHistory();
    }, RELOAD_DELAY_MS);
}
