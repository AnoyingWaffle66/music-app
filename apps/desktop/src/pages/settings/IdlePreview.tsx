import { useEffect, useRef, useState } from "react";
import type { Track } from "@music/shared-types";

import { loadTrackArtwork } from "../../components/cover-art/CoverArt";
import { NowPlaying } from "../../components/now-playing/NowPlaying";
import { PlaybackProgressDisplay } from "../../components/playback-progress/PlaybackProgressDisplay";
import {
    PlayerControls,
    type PlayerActions,
} from "../../components/player-controls/PlayerControls";
import { PlaybackState } from "../../enums/PlaybackState";
import { ALL_SONGS_SOURCE } from "../../playback-sources";
import { useLibraryStore } from "../../stores/library-store";
import { useIdleSettingStore, useVisualizerSettingStore } from "../../stores/ui-store";
import { syntheticFrameSource } from "../../visualizer/audio-frames";
import { useArtworkColor } from "../../visualizer/use-visualizer-color";
import { Visualizer } from "../../visualizer/Visualizer";
import { idleClasses } from "../player/idle-classes";
import { useBouncingCard } from "../player/use-bouncing-card";

/** Width of the preview on screen; the app window is scaled down to fit it. */
const PREVIEW_WIDTH = 480;

/** How many random songs to check for artwork before giving up. */
const MAX_ATTEMPTS = 25;

const noop = () => {};

const PREVIEW_ACTIONS: PlayerActions = {
    togglePlayback: noop,
    previous: noop,
    next: noop,
    cycleRepeat: noop,
    toggleShuffle: noop,
    setVolume: noop,
};

/** Shown when the library has no song with everything the card displays. */
const DEFAULT_TRACK: Track = {
    id: "idle-preview",
    title: "Song Title",
    artist: "Artist Name",
    duration: 214,
    sourceId: "",
    uri: "",
};

type Pick =
    | { status: "loading" }
    | { status: "none" }
    | { status: "found"; track: Track; artwork: string };

function shuffled<T>(items: T[]): T[] {
    const result = [...items];

    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
    }

    return result;
}

/** Whether the card can show every field for this track (artwork is checked separately). */
function hasCardFields(track: Track): boolean {
    return Boolean(track.title?.trim() && track.artist?.trim() && track.uri && (track.duration ?? 0) > 0);
}

/**
 * Picks a random library song that has a title, artist, duration and
 * artwork, trying others until one does. `reroll` picks a different one.
 */
function usePreviewTrack() {
    const tracks = useLibraryStore(state => state.tracks);
    const [pick, setPick] = useState<Pick>({ status: "loading" });
    const [attempt, setAttempt] = useState(0);
    const currentId = useRef<string | null>(null);
    // Re-pick when the library finishes loading, not on every later change
    // (e.g. a finished download), so the preview doesn't swap songs by itself.
    const libraryLoaded = tracks.length > 0;

    useEffect(() => {
        let cancelled = false;

        const candidates = shuffled(
            useLibraryStore.getState().tracks.filter(track => hasCardFields(track) && track.id !== currentId.current)
        ).slice(0, MAX_ATTEMPTS);

        void (async () => {
            for (const track of candidates) {
                const artwork = await loadTrackArtwork(track.uri).catch(() => null);

                if (cancelled) return;

                if (artwork) {
                    currentId.current = track.id;
                    setPick({ status: "found", track, artwork });
                    return;
                }
            }

            // Keep the current song if rerolling found nothing else.
            if (!cancelled && currentId.current === null) setPick({ status: "none" });
        })();

        return () => {
            cancelled = true;
        };
    }, [libraryLoaded, attempt]);

    return {
        pick,
        index: pick.status === "found" ? tracks.indexOf(pick.track) : 0,
        count: pick.status === "found" ? tracks.length : 12,
        canReroll: tracks.some(hasCardFields),
        reroll: () => setAttempt(n => n + 1),
    };
}

function useWindowSize() {
    const [size, setSize] = useState(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
    }));

    useEffect(() => {
        const update = () => setSize({ width: window.innerWidth, height: window.innerHeight });

        window.addEventListener("resize", update);
        return () => window.removeEventListener("resize", update);
    }, []);

    return size;
}

/**
 * A scaled-down Player page in idle mode, built from the same markup and
 * classes as the real one so it reflects the current idle settings.
 */
export function IdlePreview() {
    const idleCard = useIdleSettingStore(state => state.idleCard);
    const { pick, index, count, canReroll, reroll } = usePreviewTrack();
    const windowSize = useWindowSize();
    const idleVisualizer = useIdleSettingStore(state => state.idleVisualizer);
    const visualizer = useVisualizerSettingStore(state => state.visualizer);
    const visualizerColor = useArtworkColor(
        pick.status === "found" ? pick.artwork : null,
        visualizer.color
    );

    const classes = idleClasses(true, idleCard, idleVisualizer, visualizer.style);
    const stageRef = useRef<HTMLDivElement>(null);
    const cardRef = useRef<HTMLDivElement>(null);
    // The stage only exists once a song is picked; start then so it's found.
    useBouncingCard(stageRef, cardRef, classes.bounce && pick.status !== "loading", idleCard.bounceSpeed);
    const scale = PREVIEW_WIDTH / windowSize.width;
    const track = pick.status === "found" ? pick.track : DEFAULT_TRACK;
    const duration = track.duration ?? 0;

    return (
        <div className="idle-preview">
            <div
                className="idle-preview__frame"
                style={{ width: PREVIEW_WIDTH, height: windowSize.height * scale }}
                aria-label="Preview of the Player page while idle"
                role="img"
            >
                <div
                    className="idle-preview__viewport"
                    style={{
                        width: windowSize.width,
                        height: windowSize.height,
                        transform: `scale(${scale})`,
                    }}
                    inert
                >
                    {pick.status !== "loading" && (
                        <div className={"player-page" + classes.page}>
                            <div
                                key={pick.status === "found" ? pick.artwork : "default"}
                                className={
                                    pick.status === "found"
                                        ? "player-page__backdrop"
                                        : "player-page__backdrop idle-preview__default-backdrop"
                                }
                                style={
                                    pick.status === "found"
                                        ? { backgroundImage: `url("${pick.artwork}")` }
                                        : undefined
                                }
                            />

                            {classes.visualizer && (
                                <div
                                    className={`player-page__viz player-page__viz--${classes.visualizer.layout} player-page__viz--visible`}
                                >
                                    <Visualizer
                                        frames={syntheticFrameSource}
                                        style={classes.visualizer.style}
                                        settings={visualizer}
                                        color={visualizerColor}
                                    />
                                </div>
                            )}

                            <div className="player-stage" ref={stageRef}>
                                <div ref={cardRef} className={"player" + classes.card}>
                                    <NowPlaying
                                        track={track}
                                        source={ALL_SONGS_SOURCE}
                                        currentIndex={index}
                                        trackCount={count}
                                        isPlayingFromPriority={false}
                                        inlineMeta={classes.inlineMeta}
                                        square={classes.square}
                                    />

                                    <div className="player__section player__section--progress">
                                        <div className="player__section-inner">
                                            <PlaybackProgressDisplay
                                                position={duration * 0.35}
                                                duration={duration}
                                                onSeek={noop}
                                                onSeekComplete={noop}
                                            />
                                        </div>
                                    </div>

                                    <div className="player__section player__section--controls">
                                        <div className="player__section-inner">
                                            <PlayerControls
                                                state={PlaybackState.PLAYING}
                                                volume={0.6}
                                                looping={false}
                                                repeatOne={false}
                                                shuffle={false}
                                                hasTracks
                                                currentTrackId={
                                                    pick.status === "found" ? track.id : undefined
                                                }
                                                queueVisible={false}
                                                onToggleQueue={noop}
                                                actions={PREVIEW_ACTIONS}
                                            />
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {canReroll && (
                <button type="button" className="link-button idle-preview__reroll" onClick={reroll}>
                    Try another song
                </button>
            )}
        </div>
    );
}
