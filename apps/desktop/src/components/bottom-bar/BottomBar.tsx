import { useEffect } from "react";
import type { PlaybackSnapshot } from "../../playback-controller";
import { usePlayback } from "../../playback-context";
import { usePlaybackSelector } from "../../use-playback";
import { useNavigationStore } from "../../stores/ui-store";
import { getNowPlayingMenuItems } from "../../track-actions";
import { ContextMenu, useMenuAnchor } from "../context-menu/ContextMenu";
import { CoverArt } from "../cover-art/CoverArt";
import { IconButton } from "../icon-button/IconButton";
import {
    LyricsIcon,
    NextIcon,
    PreviousIcon,
    QueueIcon,
    ShuffleIcon,
} from "../icons/icons";
import { RepeatButton } from "../player-controls/RepeatButton";
import { LikeButton } from "../like-button/LikeButton";
import { PlaybackButton } from "../playback-button/PlaybackButton";
import { LivePlaybackProgress } from "../playback-progress/LivePlaybackProgress";
import { VolumeControl } from "../player-controls/VolumeControl";
import { DevicesButton } from "../devices/DevicesButton";
import "./BottomBar.css";

const selectBarState = (snapshot: PlaybackSnapshot) => ({
    state: snapshot.state,
    volume: snapshot.volume,
    looping: snapshot.looping,
    repeatOne: snapshot.repeatOne,
    shuffle: snapshot.shuffle,
    queueVersion: snapshot.queueVersion,
});

/** Back to where the Lyrics page was opened from, else the Player. */
function leaveLyrics() {
    const { back, goBack, navigate } = useNavigationStore.getState();
    if (back.length > 0) goBack();
    else navigate({ name: "player" });
}

/** Always-visible now-playing strip with compact controls. */
export function BottomBar() {
    const { controller, actions } = usePlayback();
    const playback = usePlaybackSelector(controller, selectBarState);
    const onPlayerPage = useNavigationStore(state => state.page.name === "player");
    const onLyricsPage = useNavigationStore(state => state.page.name === "lyrics");
    const queueVisible = useNavigationStore(state => state.queueVisible);
    const navigate = useNavigationStore(state => state.navigate);
    const toggleQueue = useNavigationStore(state => state.toggleQueue);
    const showQueue = useNavigationStore(state => state.showQueue);

    const track = controller.queue.getCurrentTrack();
    const hasTracks = controller.queue.getTracks().length > 0 || track !== null;
    const openPlayer = () => navigate({ name: "player" });
    const toggleLyrics = () => (onLyricsPage ? leaveLyrics() : navigate({ name: "lyrics" }));
    const trackMenu = useMenuAnchor();
    const closeTrackMenu = trackMenu.close;

    // The menu acts on the song that was right-clicked, not whatever follows.
    useEffect(() => closeTrackMenu(), [track?.id, closeTrackMenu]);

    return (
        <footer className="bottom-bar">
            <div
                className="bottom-bar__track"
                onContextMenu={track ? trackMenu.openAtCursor : undefined}
            >
                {track ? (
                    <>
                        <button
                            className="bottom-bar__artwork"
                            onClick={openPlayer}
                            title="Open player"
                            aria-label="Open player"
                        >
                            <CoverArt trackUri={track.uri} width={56} height={56} />
                        </button>

                        <div className="bottom-bar__metadata">
                            <button className="bottom-bar__title" onClick={openPlayer}>
                                {track.title}
                            </button>
                            <span className="bottom-bar__artist">
                                {track.artist ?? "Unknown Artist"}
                            </span>
                        </div>

                        <LikeButton trackId={track.id} />
                    </>
                ) : (
                    <span className="bottom-bar__idle">Nothing playing</span>
                )}

                {track && trackMenu.anchor && (
                    <ContextMenu
                        anchor={trackMenu.anchor}
                        items={getNowPlayingMenuItems(track)}
                        onClose={trackMenu.close}
                    />
                )}
            </div>

            <div className="bottom-bar__center">
                <div className="bottom-bar__controls">
                    <RepeatButton
                        looping={playback.looping}
                        repeatOne={playback.repeatOne}
                        onClick={actions.player.cycleRepeat}
                    />

                    <IconButton
                        label="Previous track"
                        onClick={actions.player.previous}
                        disabled={!hasTracks}
                    >
                        <PreviousIcon />
                    </IconButton>

                    <PlaybackButton
                        state={playback.state}
                        onClick={actions.player.togglePlayback}
                    />

                    <IconButton
                        label="Next track"
                        onClick={actions.player.next}
                        disabled={!hasTracks}
                    >
                        <NextIcon />
                    </IconButton>

                    {/* Mirrors the repeat button so play stays centered. */}
                    <IconButton
                        label="Toggle shuffle"
                        className="shuffle-button"
                        active={playback.shuffle}
                        onClick={actions.player.toggleShuffle}
                    >
                        <ShuffleIcon />
                    </IconButton>
                </div>

                <LivePlaybackProgress controller={controller} compact />
            </div>

            <div className="bottom-bar__right">
                <DevicesButton />

                <IconButton
                    label="Lyrics"
                    className="lyrics-button"
                    active={onLyricsPage}
                    onClick={toggleLyrics}
                >
                    <LyricsIcon />
                </IconButton>

                <IconButton
                    label="Queue"
                    className="queue-button"
                    active={onPlayerPage && queueVisible}
                    onClick={onPlayerPage ? toggleQueue : showQueue}
                >
                    <QueueIcon />
                </IconButton>

                <VolumeControl volume={playback.volume} onChange={actions.player.setVolume} />
            </div>
        </footer>
    );
}
