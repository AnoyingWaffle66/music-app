import { create } from "zustand";
import type { Track } from "@music/shared-types";

/** Where a track was long-pressed, for actions that depend on it. */
export interface TrackContext {
    playlistId?: string;
    entryId?: string;
}

interface TrackSheetState {
    track: Track | null;
    context: TrackContext;
}

export const useTrackSheet = create<TrackSheetState>(() => ({
    track: null,
    context: {},
}));

export function openTrackSheet(track: Track, context: TrackContext = {}): void {
    useTrackSheet.setState({ track, context });
}

export function closeTrackSheet(): void {
    useTrackSheet.setState({ track: null, context: {} });
}
