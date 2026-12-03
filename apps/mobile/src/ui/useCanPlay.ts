import { useCallback } from "react";
import { useFolder } from "../library/folder";
import { useOffline } from "../offline/downloads";
import { useSession } from "../server/session";

/** Whether a song can play now: in the music folder, kept on the phone, or the server is reachable. */
export function useCanPlay(): (trackId: string) => boolean {
    const online = useSession(state => state.status.kind === "online");
    const kept = useOffline(state => state.kept);
    const folder = useFolder(state => state.paths);
    return useCallback(
        (trackId: string) => online || kept.has(trackId) || folder.has(trackId),
        [online, kept, folder],
    );
}
