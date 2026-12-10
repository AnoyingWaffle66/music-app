import { create } from "zustand";
import { libraryStatusSchema } from "@music/api-client";
import { notify } from "../ui/toast-store";
import { serverClient } from "./session";

/**
 * Whether the server can read its music folder. A network drive the server
 * keeps its music on can drop out; the songs stay listed, but they can't be
 * played or downloaded into it until it's back.
 */
export const useServerFolderProblem = create<{ problem: string | null }>(() => ({ problem: null }));

/** A `library` event (or a fetched status): warns once when the folder drops out. */
export function applyLibraryStatus(payload: unknown): void {
    const parsed = libraryStatusSchema.safeParse(payload);
    if (!parsed.success) return;

    const problem = parsed.data.folderProblem ?? null;
    const before = useServerFolderProblem.getState().problem;

    useServerFolderProblem.setState({ problem });
    if (problem && !before) notify(problem);
}

export async function loadLibraryStatus(): Promise<void> {
    try {
        applyLibraryStatus(await (await serverClient()).libraryStatus());
    } catch {
        // Offline: the next connection catches up.
    }
}

export function forgetLibraryStatus(): void {
    useServerFolderProblem.setState({ problem: null });
}
