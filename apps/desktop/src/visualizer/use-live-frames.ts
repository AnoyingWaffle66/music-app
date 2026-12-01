import { useMemo } from "react";

import { usePlayback } from "../playback-context";
import { liveFrameSource, type FrameSource } from "./audio-frames";

/** Frames of the audio that's playing, for `<Visualizer frames={...}>`. */
export function useLiveFrames(): FrameSource {
    const { controller } = usePlayback();
    return useMemo(() => liveFrameSource(controller), [controller]);
}
