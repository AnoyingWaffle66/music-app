import { useCallback } from "react";
import { useOffline } from "../offline/downloads";
import { useSession } from "../server/session";

/** Whether a song can play now: online, or kept on the phone. */
export function useCanPlay(): (trackId: string) => boolean {
    const online = useSession(state => state.status.kind === "online");
    const kept = useOffline(state => state.kept);
    return useCallback((trackId: string) => online || kept.has(trackId), [online, kept]);
}
