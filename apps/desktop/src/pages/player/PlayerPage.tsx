import { useMemo, useRef } from "react";
import { PlaybackState } from "../../enums/PlaybackState";
import { useTrackArtwork } from "../../components/cover-art/CoverArt";
import { NowPlaying } from "../../components/now-playing/NowPlaying";
import { LivePlaybackProgress } from "../../components/playback-progress/LivePlaybackProgress";
import { PlayerControls } from "../../components/player-controls/PlayerControls";
import { PlayerStatus } from "../../components/player-status/PlayerStatus";
import { Queue } from "../../components/queue/queue";
import type { PlaybackSnapshot } from "../../playback-controller";
import { usePlayback } from "../../playback-context";
import { useCollectionsStore } from "../../stores/collections-store";
import {
    useIdleModeStore,
    useIdleSettingStore,
    useNavigationStore,
    useVisualizerSettingStore,
} from "../../stores/ui-store";
import { usePlaybackSelector } from "../../use-playback";
import { useArtworkColor } from "../../visualizer/use-visualizer-color";
import { useLiveFrames } from "../../visualizer/use-live-frames";
import { Visualizer } from "../../visualizer/Visualizer";
import { idleClasses, visualizerLayout } from "./idle-classes";
import { useBouncingCard } from "./use-bouncing-card";

// Everything this page renders except position/duration, which only the
// progress bar reads. Excluding them keeps 100 ms ticks from re-rendering it.
const selectPlayerState = (snapshot: PlaybackSnapshot) => ({
    state: snapshot.state,
    volume: snapshot.volume,
    status: snapshot.status,
    looping: snapshot.looping,
    repeatOne: snapshot.repeatOne,
    shuffle: snapshot.shuffle,
    queueVersion: snapshot.queueVersion,
});

/** The full-size player with the queue; the app's original single view. */
export function PlayerPage() {
    const { controller, actions } = usePlayback();
    const playback = usePlaybackSelector(controller, selectPlayerState);
    const queueVisible = useNavigationStore(state => state.queueVisible);
    const toggleQueue = useNavigationStore(state => state.toggleQueue);
    const idle = useIdleModeStore(state => state.active);
    const idleCard = useIdleSettingStore(state => state.idleCard);
    const idleVisualizer = useIdleSettingStore(state => state.idleVisualizer);
    const visualizer = useVisualizerSettingStore(state => state.visualizer);
    const classes = idleClasses(idle, idleCard, idleVisualizer, visualizer.style);
    const frames = useLiveFrames();
    const stageRef = useRef<HTMLDivElement>(null);
    const cardRef = useRef<HTMLDivElement>(null);
    useBouncingCard(stageRef, cardRef, classes.bounce, idleCard.bounceSpeed);

    const queue = controller.queue;
    const tracks = queue.getTracks();
    const currentIndex = queue.getCurrentIndex();
    const priorityCurrent = queue.getPriorityCurrent();
    const currentTrack = queue.getCurrentTrack();
    const savedSource = queue.getSource();

    // The source keeps the name the playlist had when it started playing;
    // show the current name in case it was renamed since.
    const playlistName = useCollectionsStore(state =>
        savedSource?.kind === "playlist"
            ? state.playlists.find(p => p.id === savedSource.id)?.name
            : undefined
    );

    const source = useMemo(
        () =>
            savedSource && playlistName
                ? { ...savedSource, name: playlistName }
                : savedSource,
        [savedSource, playlistName]
    );

    const backdropSrc = useTrackArtwork(currentTrack?.uri);
    const visualizerColor = useArtworkColor(backdropSrc, visualizer.color);

    return (
        <div className={"player-page" + classes.page}>
            {backdropSrc && (
                <div
                    key={backdropSrc}
                    className="player-page__backdrop"
                    style={{ backgroundImage: `url("${backdropSrc}")` }}
                    aria-hidden="true"
                />
            )}

            {/* Stays mounted while enabled so it can fade out when idle ends. */}
            {idleVisualizer.enabled && (
                <div
                    className={[
                        "player-page__viz",
                        `player-page__viz--${visualizerLayout(visualizer.style, idleVisualizer.size)}`,
                        classes.visualizer ? "player-page__viz--visible" : "",
                    ].join(" ")}
                    aria-hidden="true"
                >
                    <Visualizer
                        frames={frames}
                        style={visualizer.style}
                        settings={visualizer}
                        color={visualizerColor}
                        active={classes.visualizer !== null}
                    />
                </div>
            )}

            <div className="player-stage" ref={stageRef}>
                {/* The "Now Playing" card */}
                <div
                    ref={cardRef}
                    className={"player" + classes.card}
                    aria-label="Now Playing"
                    inert={classes.cardHidden}
                >
                    <NowPlaying
                        track={currentTrack}
                        source={source}
                        currentIndex={currentIndex}
                        trackCount={tracks.length}
                        isPlayingFromPriority={priorityCurrent !== null}
                        inlineMeta={classes.inlineMeta}
                        square={classes.square}
                    />

                    {/* Sections collapse smoothly when the simplified card hides them. */}
                    <div className="player__section player__section--progress">
                        <div className="player__section-inner">
                            <LivePlaybackProgress controller={controller} />
                        </div>
                    </div>

                    <div className="player__section player__section--controls">
                        <div className="player__section-inner">
                            <PlayerControls
                                state={playback.state}
                                volume={playback.volume}
                                looping={playback.looping}
                                repeatOne={playback.repeatOne}
                                shuffle={playback.shuffle}
                                hasTracks={tracks.length > 0}
                                currentTrackId={currentTrack?.id}
                                queueVisible={queueVisible}
                                onToggleQueue={toggleQueue}
                                actions={actions.player}
                            />

                            <PlayerStatus status={playback.status} />
                        </div>
                    </div>

                    <Queue
                        // Collapsed while idle without forgetting that it was open.
                        className={queueVisible && !idle ? "" : "queue--hidden"}
                        tracks={tracks}
                        currentIndex={currentIndex}
                        priorityEntries={queue.getPriorityEntries()}
                        priorityCurrent={priorityCurrent}
                        isLooping={playback.looping}
                        isPlaying={playback.state === PlaybackState.PLAYING}
                        actions={actions.queue}
                    />
                </div>
            </div>
        </div>
    );
}
