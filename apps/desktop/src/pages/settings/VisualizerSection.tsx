import { settingsSectionDomId } from "./settings-sections";
import Slider from "rc-slider";

import type { PlaybackSnapshot } from "../../playback-controller";
import { usePlayback } from "../../playback-context";
import {
    COVER_SPIN_SECONDS_MAX,
    COVER_SPIN_SECONDS_MIN,
    type CoverSpinDirection,
    VISUALIZER_SENSITIVITY_MAX,
    VISUALIZER_SENSITIVITY_MIN,
    VISUALIZER_SMOOTHING_MAX,
    VISUALIZER_STYLES,
    type VisualizerBarCount,
    type VisualizerColor,
} from "../../settings";
import {
    setShowVisualizerPage,
    setVisualizerOption,
    useVisualizerSettingStore,
} from "../../stores/ui-store";
import { usePlaybackSelector } from "../../use-playback";
import { syntheticFrameSource } from "../../visualizer/audio-frames";
import { useVisualizerColor } from "../../visualizer/use-visualizer-color";
import { Visualizer } from "../../visualizer/Visualizer";
import { STYLE_LABELS } from "../visualizer/VisualizerPage";
import { Segmented } from "./Segmented";

const COLOR_OPTIONS: { value: VisualizerColor; label: string }[] = [
    { value: "artwork", label: "From cover art" },
    { value: "accent", label: "Accent" },
];

const DENSITY_OPTIONS: { value: VisualizerBarCount; label: string }[] = [
    { value: 32, label: "Low" },
    { value: 64, label: "Medium" },
    { value: 96, label: "High" },
];

const SPIN_DIRECTION_OPTIONS: { value: CoverSpinDirection; label: string }[] = [
    { value: "clockwise", label: "Clockwise" },
    { value: "counterclockwise", label: "Counter-clockwise" },
];

const SPIN_SPEED_MARKS = { [COVER_SPIN_SECONDS_MIN]: "Slow", [COVER_SPIN_SECONDS_MAX]: "Fast" };

/**
 * Spin speed is stored as seconds per turn (fewer is faster). The slider shows
 * the mirror of that so right is faster and the track fills from the left.
 */
const mirrorSpinSeconds = (value: number) => COVER_SPIN_SECONDS_MIN + COVER_SPIN_SECONDS_MAX - value;

const SENSITIVITY_MARKS = { 0.25: "Low", 1: "Normal", 2: "High" };
const SMOOTHING_MARKS = { 0: "Snappy", [VISUALIZER_SMOOTHING_MAX]: "Smooth" };

const selectQueueVersion = (snapshot: PlaybackSnapshot) => ({
    queueVersion: snapshot.queueVersion,
});

/** Look of the visualizer on its page and in idle mode. */
export function VisualizerSection() {
    const showPage = useVisualizerSettingStore(state => state.showVisualizerPage);
    const settings = useVisualizerSettingStore(state => state.visualizer);

    // The style previews use the current song's color, like the real thing.
    const { controller } = usePlayback();
    usePlaybackSelector(controller, selectQueueVersion);
    const color = useVisualizerColor(controller.queue.getCurrentTrack()?.uri, settings.color);

    return (
        <section className="settings-card" id={settingsSectionDomId("visualizer")}>
            <h2 className="settings-card__title">Visualizer (CPU intensive)</h2>

            <label className="settings-check">
                <input
                    type="checkbox"
                    checked={showPage}
                    onChange={event => setShowVisualizerPage(event.target.checked)}
                />
                Show the Visualizer page in the sidebar
            </label>

            <p className="settings-card__text settings-card__text--muted">
                These options apply to the Visualizer page and to the visualizer in idle mode
                (see Player).
            </p>

            <div className="settings-viz">
                <div className="settings-idle-card__group">
                    <span className="settings-idle-card__label" id="viz-style">Style</span>
                    <div className="settings-viz__styles" role="radiogroup" aria-labelledby="viz-style">
                        {VISUALIZER_STYLES.map(style => (
                            <button
                                key={style}
                                type="button"
                                role="radio"
                                aria-checked={settings.style === style}
                                className={
                                    settings.style === style
                                        ? "settings-viz__style settings-viz__style--selected"
                                        : "settings-viz__style"
                                }
                                onClick={() => setVisualizerOption({ style })}
                            >
                                <div className="settings-viz__style-preview">
                                    <Visualizer
                                        frames={syntheticFrameSource}
                                        style={style}
                                        settings={{ ...settings, barCount: 32 }}
                                        color={color}
                                    />
                                </div>
                                {STYLE_LABELS[style]}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="settings-idle-card__group">
                    <span className="settings-idle-card__label">Radial cover</span>
                    <label className="settings-check">
                        <input
                            type="checkbox"
                            checked={settings.spinCover}
                            onChange={event => setVisualizerOption({ spinCover: event.target.checked })}
                        />
                        Spin the cover art
                    </label>
                    {settings.spinCover && (
                        <div className="settings-idle-card__columns">
                            <div className="settings-idle-card__group">
                                <span className="settings-idle-card__label">Spin direction</span>
                                <Segmented
                                    label="Spin direction"
                                    options={SPIN_DIRECTION_OPTIONS}
                                    value={settings.spinDirection}
                                    onChange={value => setVisualizerOption({ spinDirection: value })}
                                />
                            </div>
                            <div className="settings-idle-card__group">
                                <span className="settings-idle-card__label">Spin speed</span>
                                <div className="settings-viz__slider">
                                    <Slider
                                        min={COVER_SPIN_SECONDS_MIN}
                                        max={COVER_SPIN_SECONDS_MAX}
                                        step={1}
                                        marks={SPIN_SPEED_MARKS}
                                        value={mirrorSpinSeconds(settings.spinSeconds)}
                                        onChange={value => setVisualizerOption({ spinSeconds: mirrorSpinSeconds(Number(value)) })}
                                        ariaLabelForHandle="Cover spin speed"
                                    />
                                </div>
                            </div>
                        </div>
                    )}
                    <label className="settings-check">
                        <input
                            type="checkbox"
                            checked={settings.vinylCover}
                            onChange={event => setVisualizerOption({ vinylCover: event.target.checked })}
                        />
                        Show the cover as a vinyl record
                    </label>
                    <p className="settings-card__text settings-card__text--muted">
                        Applies to the Radial style on the Visualizer page.
                    </p>
                </div>

                <div className="settings-idle-card__columns">
                    <div className="settings-idle-card__group">
                        <span className="settings-idle-card__label">Color</span>
                        <Segmented
                            label="Color"
                            options={COLOR_OPTIONS}
                            value={settings.color}
                            onChange={value => setVisualizerOption({ color: value })}
                        />
                    </div>

                    <div className="settings-idle-card__group">
                        <span className="settings-idle-card__label">Bar density</span>
                        <Segmented
                            label="Bar density"
                            options={DENSITY_OPTIONS}
                            value={settings.barCount}
                            onChange={value => setVisualizerOption({ barCount: value })}
                        />
                    </div>
                </div>

                <div className="settings-viz__sliders">
                    <div className="settings-idle-card__group">
                        <span className="settings-idle-card__label">Sensitivity</span>
                        <div className="settings-viz__slider">
                            <Slider
                                min={VISUALIZER_SENSITIVITY_MIN}
                                max={VISUALIZER_SENSITIVITY_MAX}
                                step={0.05}
                                marks={SENSITIVITY_MARKS}
                                value={settings.sensitivity}
                                onChange={value => setVisualizerOption({ sensitivity: Number(value) })}
                                ariaLabelForHandle="Visualizer sensitivity"
                            />
                        </div>
                    </div>

                    <div className="settings-idle-card__group">
                        <span className="settings-idle-card__label">Smoothing</span>
                        <div className="settings-viz__slider">
                            <Slider
                                min={0}
                                max={VISUALIZER_SMOOTHING_MAX}
                                step={0.05}
                                marks={SMOOTHING_MARKS}
                                value={settings.smoothing}
                                onChange={value => setVisualizerOption({ smoothing: Number(value) })}
                                ariaLabelForHandle="Visualizer smoothing"
                            />
                        </div>
                    </div>
                </div>
            </div>
        </section>
    );
}
