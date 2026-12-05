import { useCallback } from "react";
import { useFolder } from "../library/folder";
import { useOffline } from "../offline/downloads";
import { peerOnline, usePeerSession } from "../peer/peer-session";
import { useSession } from "../server/session";
import { useSettings } from "../settings";

/**
 * Whether a song can play now: in the music folder, kept on the phone, or
 * the server (or, syncing with devices directly, another device) is reachable.
 */
export function useCanPlay(): (trackId: string) => boolean {
    const serverOnline = useSession(state => state.status.kind === "online");
    const peer = useSettings(state => state.peer);
    const devicesOnline = usePeerSession(state => peerOnline(state.status));
    const online = serverOnline || (peer && devicesOnline);
    const kept = useOffline(state => state.kept);
    const folder = useFolder(state => state.paths);
    return useCallback(
        (trackId: string) => online || kept.has(trackId) || folder.has(trackId),
        [online, kept, folder],
    );
}
