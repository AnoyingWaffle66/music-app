import { createContext, useContext, type ReactNode } from "react";
import type { PlaybackControllerDesktop } from "./playback-controller";
import type { AllPlayerActions } from "./use-player-actions";

interface PlaybackContextValue {
    controller: PlaybackControllerDesktop;
    actions: AllPlayerActions;
}

const PlaybackContext = createContext<PlaybackContextValue | null>(null);

/** Gives pages access to the controller without threading it through props. */
export function PlaybackProvider({
    value,
    children,
}: {
    value: PlaybackContextValue;
    children: ReactNode;
}) {
    return <PlaybackContext.Provider value={value}>{children}</PlaybackContext.Provider>;
}

export function usePlayback(): PlaybackContextValue {
    const value = useContext(PlaybackContext);

    if (!value) throw new Error("usePlayback must be used inside PlaybackProvider");

    return value;
}
