import type { CSSProperties, ReactNode } from "react";

import { CoverArt, useTrackArtwork } from "../../components/cover-art/CoverArt";
import {
    VisualizerIcon,
    VisualizerMirroredIcon,
    VisualizerRadialIcon,
    VisualizerWaveIcon,
} from "../../components/icons/icons";
import { PlaybackState } from "../../enums/PlaybackState";
import type { PlaybackSnapshot } from "../../playback-controller";
import { usePlayback } from "../../playback-context";
import { VISUALIZER_STYLES, type VisualizerStyle } from "../../settings";
import {
    setVisualizerOption,
    useIdleModeStore,
    useVisualizerSettingStore,
} from "../../stores/ui-store";
import { usePlaybackSelector } from "../../use-playback";
import { useArtworkColor } from "../../visualizer/use-visualizer-color";
import { useLiveFrames } from "../../visualizer/use-live-frames";
import { Visualizer } from "../../visualizer/Visualizer";
import "./visualizer.css";

export const STYLE_LABELS: Record<VisualizerStyle, string> = {
    bars: "Spectrum bars",
    mirrored: "Mirrored bars",
    wave: "Waveform",
    radial: "Radial",
};

export const STYLE_ICONS: Record<VisualizerStyle, ReactNode> = {
    bars: <VisualizerIcon />,
    mirrored: <VisualizerMirroredIcon />,
    wave: <VisualizerWaveIcon />,
    radial: <VisualizerRadialIcon />,
};

// Re-render only when the queue changes (i.e. possibly a new track) or
// playback starts/stops (the spinning cover pauses with the music).
const selectQueueAndState = (snapshot: PlaybackSnapshot) => ({
    queueVersion: snapshot.queueVersion,
    state: snapshot.state,
});

/** A full-page visualizer over the blurred cover of the current song. */
export function VisualizerPage() {
    const { controller } = usePlayback();
    const { state } = usePlaybackSelector(controller, selectQueueAndState);
    const playing = state === PlaybackState.PLAYING;

    const track = controller.queue.getCurrentTrack();
    const idle = useIdleModeStore(state => state.active);
    const settings = useVisualizerSettingStore(state => state.visualizer);
    const frames = useLiveFrames();
    const backdropSrc = useTrackArtwork(track?.uri);
    const color = useArtworkColor(backdropSrc, settings.color);

    return (
        <div
            className={[
                "visualizer-page",
                `visualizer-page--${settings.style}`,
                idle ? "visualizer-page--idle" : "",
            ].join(" ")}
        >
            {backdropSrc && (
                <div
                    key={backdropSrc}
                    className="player-page__backdrop"
                    style={{ backgroundImage: `url("${backdropSrc}")` }}
                    aria-hidden="true"
                />
            )}

            <div className="visualizer-page__canvas">
                <Visualizer frames={frames} style={settings.style} settings={settings} color={color} />
            </div>

            {/* The cover sits inside the radial style's ring. */}
            {settings.style === "radial" && track && (
                <div
                    className={
                        settings.vinylCover
                            ? "visualizer-page__ring-cover visualizer-page__ring-cover--vinyl"
                            : "visualizer-page__ring-cover"
                    }
                >
                    {/* Only the disc turns, so the vinyl sheen on the outer element stays put. */}
                    <div
                        className={[
                            "visualizer-page__disc",
                            settings.spinCover ? "visualizer-page__disc--spin" : "",
                            settings.spinDirection === "counterclockwise"
                                ? "visualizer-page__disc--ccw"
                                : "",
                            playing ? "" : "visualizer-page__disc--paused",
                        ].join(" ")}
                        style={{ "--spin-seconds": `${settings.spinSeconds}s` } as CSSProperties}
                    >
                        <div className="visualizer-page__label">
                            <CoverArt trackUri={track.uri} fill />
                        </div>
                    </div>
                </div>
            )}

            <div className="visualizer-page__info">
                <div className="visualizer-page__title">{track?.title ?? "Nothing playing"}</div>
                {track && (
                    <div className="visualizer-page__artist">{track.artist ?? "Unknown Artist"}</div>
                )}
            </div>

            <div className="visualizer-page__styles" role="radiogroup" aria-label="Visualizer style">
                {VISUALIZER_STYLES.map(style => (
                    <button
                        key={style}
                        type="button"
                        role="radio"
                        aria-checked={settings.style === style}
                        aria-label={STYLE_LABELS[style]}
                        title={STYLE_LABELS[style]}
                        className={
                            settings.style === style
                                ? "visualizer-page__style visualizer-page__style--selected"
                                : "visualizer-page__style"
                        }
                        onClick={() => setVisualizerOption({ style })}
                    >
                        {STYLE_ICONS[style]}
                    </button>
                ))}
            </div>
        </div>
    );
}
