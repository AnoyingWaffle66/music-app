import { useSyncExternalStore } from "react";
import { player, type PlayerSnapshot } from "./controller";

/** The player's state, re-rendering on every change. */
export function usePlayer(): PlayerSnapshot {
    return useSyncExternalStore(player.subscribe, player.getSnapshot);
}
