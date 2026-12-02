import { create } from "zustand";
import type { Play } from "@music/api-client";
import { describeServerError, serverClient } from "./session";

const HISTORY_PAGE = 200;
const RELOAD_DELAY_MS = 2000;

interface HistoryState {
    plays: Play[];
    status: "idle" | "loading" | "ready" | "error";
    error: string | null;
}

/** The server's listening history, newest first. */
export const useHistory = create<HistoryState>(() => ({
    plays: [],
    status: "idle",
    error: null,
}));

export async function loadHistory(): Promise<void> {
    if (useHistory.getState().status === "idle") useHistory.setState({ status: "loading" });
    try {
        const plays = await (await serverClient()).history(HISTORY_PAGE);
        useHistory.setState({ plays, status: "ready", error: null });
    } catch (error) {
        useHistory.setState({
            status: useHistory.getState().plays.length > 0 ? "ready" : "error",
            error: describeServerError(error),
        });
    }
}

let reload: ReturnType<typeof setTimeout> | null = null;

/** A `history` event: reloads if the history has been looked at. */
export function refreshHistory(): void {
    if (useHistory.getState().status === "idle" || reload) return;
    reload = setTimeout(() => {
        reload = null;
        void loadHistory();
    }, RELOAD_DELAY_MS);
}
