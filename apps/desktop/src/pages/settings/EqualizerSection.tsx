import { invoke } from "@tauri-apps/api/core";
import Slider from "rc-slider";
import { useEffect, useState } from "react";

import {
    type AudioEffectsSettings,
    DEFAULT_AUDIO_EFFECTS,
    EQ_BANDS_HZ,
    EQ_GAIN_DB_MAX,
    EQ_PRESETS,
    type LoudnessTarget,
} from "../../settings";
import { setAudioEffects, useAudioEffectsStore } from "../../stores/audio-effects-store";
import { Segmented } from "./Segmented";
import { settingsSectionDomId } from "./settings-sections";

const TARGET_OPTIONS: { value: LoudnessTarget; label: string }[] = [
    { value: -18, label: "Quiet" },
    { value: -14, label: "Normal" },
    { value: -11, label: "Loud" },
];

const GAIN_MARKS = { [-EQ_GAIN_DB_MAX]: `−${EQ_GAIN_DB_MAX} dB`, 0: "0", [EQ_GAIN_DB_MAX]: `+${EQ_GAIN_DB_MAX} dB` };
const BALANCE_MARKS = { [-1]: "Left", 0: "Center", 1: "Right" };
const WIDTH_MARKS = { 0: "Mono", 1: "Normal", 2: "Wide" };

const CUSTOM = "custom";

function formatDb(value: number): string {
    if (value === 0) return "0";
    return value > 0 ? `+${value}` : `−${-value}`;
}

function formatHz(hz: number): string {
    return hz >= 1000 ? `${hz / 1000}k` : `${hz}`;
}

function presetOf(bands: number[]): string {
    return EQ_PRESETS.find(preset => preset.bands.every((gain, index) => gain === bands[index]))?.name ?? CUSTOM;
}

/** The part of the settings the Reset button puts back: normalization is left alone. */
function flat(effects: AudioEffectsSettings): AudioEffectsSettings {
    return { ...DEFAULT_AUDIO_EFFECTS, normalize: effects.normalize, targetLufs: effects.targetLufs };
}

function GainSlider({ label, value, disabled, onChange }: {
    label: string;
    value: number;
    disabled: boolean;
    onChange: (value: number) => void;
}) {
    return (
        <div className="settings-idle-card__group">
            <span className="settings-idle-card__label">
                {label} <span className="settings-eq__value">{formatDb(value)} dB</span>
            </span>
            <div className="settings-viz__slider" onDoubleClick={() => !disabled && onChange(0)}>
                <Slider
                    min={-EQ_GAIN_DB_MAX}
                    max={EQ_GAIN_DB_MAX}
                    step={0.5}
                    startPoint={0}
                    marks={GAIN_MARKS}
                    value={value}
                    disabled={disabled}
                    onChange={value => onChange(Number(value))}
                    ariaLabelForHandle={label}
                />
            </div>
        </div>
    );
}

const BACKLOG_POLL_MS = 2000;

/** How many library songs are left to measure, while normalization is on. */
function useLoudnessBacklog(normalize: boolean): number {
    const [backlog, setBacklog] = useState(0);

    useEffect(() => {
        if (!normalize) {
            setBacklog(0);
            return;
        }
        const poll = () =>
            void invoke<number>("loudness_backlog")
                .then(setBacklog)
                .catch(() => {});
        poll();
        const timer = setInterval(poll, BACKLOG_POLL_MS);
        return () => clearInterval(timer);
    }, [normalize]);

    return backlog;
}

/** Settings > Equalizer: how songs sound, applied by the player as they play. */
export function EqualizerSection() {
    const effects = useAudioEffectsStore(state => state.audioEffects);
    const off = !effects.enabled;
    const preset = presetOf(effects.bands);
    const backlog = useLoudnessBacklog(effects.normalize);

    const setBand = (index: number, gain: number) =>
        setAudioEffects({ bands: effects.bands.map((old, i) => (i === index ? gain : old)) });

    return (
        <section className="settings-card" id={settingsSectionDomId("equalizer")}>
            <div className="settings-eq__header">
                <h2 className="settings-card__title">Equalizer</h2>
                <button type="button" className="button button--secondary" onClick={() => setAudioEffects(flat(effects))}>
                    Reset
                </button>
            </div>

            <div className="settings-eq">
                <div className="settings-idle-card__group">
                    <span className="settings-idle-card__label">Volume normalization</span>
                    <label className="settings-check">
                        <input
                            type="checkbox"
                            checked={effects.normalize}
                            onChange={event => setAudioEffects({ normalize: event.target.checked })}
                        />
                        Play every song at the same loudness
                    </label>
                    <Segmented
                        label="Normalization loudness"
                        options={TARGET_OPTIONS}
                        value={effects.targetLufs}
                        disabled={!effects.normalize}
                        onChange={targetLufs => setAudioEffects({ targetLufs })}
                    />
                    <p className="settings-card__text settings-card__text--muted">
                        Your library is measured in the background, once per song. A song not measured
                        yet is measured before it starts, which takes about a second. Quiet songs are only
                        turned up as far as they can go without clipping.
                    </p>
                    {backlog > 0 && (
                        <p className="settings-card__text settings-card__text--muted">
                            Measuring your library: {backlog.toLocaleString()} {backlog === 1 ? "song" : "songs"} left
                        </p>
                    )}
                </div>

                <label className="settings-check">
                    <input
                        type="checkbox"
                        checked={effects.enabled}
                        onChange={event => setAudioEffects({ enabled: event.target.checked })}
                    />
                    Apply the equalizer
                </label>

                <div className={off ? "settings-eq__controls settings-viz--disabled" : "settings-eq__controls"}>
                    <div className="settings-viz__sliders">
                        <GainSlider
                            label="Preamp"
                            value={effects.preampDb}
                            disabled={off}
                            onChange={preampDb => setAudioEffects({ preampDb })}
                        />
                        <GainSlider
                            label="Bass"
                            value={effects.bassDb}
                            disabled={off}
                            onChange={bassDb => setAudioEffects({ bassDb })}
                        />
                        <GainSlider
                            label="Treble"
                            value={effects.trebleDb}
                            disabled={off}
                            onChange={trebleDb => setAudioEffects({ trebleDb })}
                        />
                    </div>

                    <div className="settings-idle-card__group">
                        <div className="settings-eq__bands-header">
                            <span className="settings-idle-card__label">Graphic EQ</span>
                            <select
                                className="settings-eq__preset"
                                aria-label="Preset"
                                value={preset}
                                disabled={off}
                                onChange={event => {
                                    const chosen = EQ_PRESETS.find(p => p.name === event.target.value);
                                    if (chosen) setAudioEffects({ bands: [...chosen.bands] });
                                }}
                            >
                                {preset === CUSTOM && <option value={CUSTOM}>Custom</option>}
                                {EQ_PRESETS.map(p => (
                                    <option key={p.name} value={p.name}>
                                        {p.name}
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div className="settings-eq__bands">
                            {EQ_BANDS_HZ.map((hz, index) => (
                                <div
                                    key={hz}
                                    className="settings-eq__band"
                                    title="Double-click to reset"
                                    onDoubleClick={() => !off && setBand(index, 0)}
                                >
                                    <span className="settings-eq__value">{formatDb(effects.bands[index])}</span>
                                    <div className="settings-eq__band-slider">
                                        <Slider
                                            vertical
                                            min={-EQ_GAIN_DB_MAX}
                                            max={EQ_GAIN_DB_MAX}
                                            step={0.5}
                                            startPoint={0}
                                            value={effects.bands[index]}
                                            disabled={off}
                                            onChange={value => setBand(index, Number(value))}
                                            ariaLabelForHandle={`${formatHz(hz)}Hz`}
                                        />
                                    </div>
                                    <span className="settings-eq__hz">{formatHz(hz)}</span>
                                </div>
                            ))}
                        </div>
                    </div>

                    <div className="settings-viz__sliders">
                        <div className="settings-idle-card__group">
                            <span className="settings-idle-card__label">Balance</span>
                            <div className="settings-viz__slider" onDoubleClick={() => !off && setAudioEffects({ balance: 0 })}>
                                <Slider
                                    min={-1}
                                    max={1}
                                    step={0.05}
                                    startPoint={0}
                                    marks={BALANCE_MARKS}
                                    value={effects.balance}
                                    disabled={off}
                                    onChange={value => setAudioEffects({ balance: Number(value) })}
                                    ariaLabelForHandle="Balance"
                                />
                            </div>
                        </div>
                        <div className="settings-idle-card__group">
                            <span className="settings-idle-card__label">
                                Stereo width{" "}
                                <span className="settings-eq__value">{Math.round(effects.width * 100)}%</span>
                            </span>
                            <div className="settings-viz__slider" onDoubleClick={() => !off && setAudioEffects({ width: 1 })}>
                                <Slider
                                    min={0}
                                    max={2}
                                    step={0.05}
                                    startPoint={1}
                                    marks={WIDTH_MARKS}
                                    value={effects.width}
                                    disabled={off}
                                    onChange={value => setAudioEffects({ width: Number(value) })}
                                    ariaLabelForHandle="Stereo width"
                                />
                            </div>
                        </div>
                    </div>

                    <p className="settings-card__text settings-card__text--muted">
                        Double-click a slider to put it back to the middle. Loud boosts are held under
                        clipping by a limiter.
                    </p>
                </div>
            </div>
        </section>
    );
}
