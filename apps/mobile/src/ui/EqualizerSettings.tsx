import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
    DEFAULT_AUDIO_EFFECTS,
    EQ_GAIN_DB_MAX,
    EQ_PRESETS,
    type AudioEffectsSettings,
    type LoudnessTarget,
} from "@music/shared-types";
import { setAudioEffects, useLoudnessBacklog } from "../playback/equalizer";
import { useSettings } from "../settings";
import { Button } from "./Button";
import { Dropdown } from "./Dropdown";
import { Slider } from "./Slider";
import { colors } from "./theme";

const TARGETS: { value: LoudnessTarget; label: string }[] = [
    { value: -18, label: "Quiet" },
    { value: -14, label: "Normal" },
    { value: -11, label: "Loud" },
];

const PRESET_OPTIONS = EQ_PRESETS.map(preset => ({ value: preset.name, label: preset.name }));

function formatDb(value: number): string {
    if (value === 0) return "0 dB";
    return value > 0 ? `+${value} dB` : `−${-value} dB`;
}

function presetOf(bands: number[]): string | null {
    return EQ_PRESETS.find(preset => preset.bands.every((gain, index) => gain === bands[index]))?.name ?? null;
}

/** What Reset puts back: normalization is left alone. */
function flat(effects: AudioEffectsSettings): AudioEffectsSettings {
    return { ...DEFAULT_AUDIO_EFFECTS, normalize: effects.normalize, targetLufs: effects.targetLufs };
}

function Labelled({ label, value, children }: { label: string; value?: string; children: React.ReactNode }) {
    return (
        <View style={styles.group}>
            <View style={styles.line}>
                <Text style={styles.label}>{label}</Text>
                {value !== undefined && <Text style={styles.value}>{value}</Text>}
            </View>
            {children}
        </View>
    );
}

function GainSlider({ label, value, disabled, onChange }: {
    label: string;
    value: number;
    disabled: boolean;
    onChange: (value: number) => void;
}) {
    return (
        <Labelled label={label} value={formatDb(value)}>
            <Slider
                label={label}
                min={-EQ_GAIN_DB_MAX}
                max={EQ_GAIN_DB_MAX}
                step={0.5}
                origin={0}
                resetTo={0}
                value={value}
                disabled={disabled}
                onChange={onChange}
            />
        </Labelled>
    );
}

/** Settings > Equalizer: how songs sound, as on the desktop (without the 10 band sliders). */
export function EqualizerSettings() {
    const effects = useSettings(state => state.audioEffects);
    const backlog = useLoudnessBacklog(effects.normalize);
    const off = !effects.enabled;
    const preset = presetOf(effects.bands);

    return (
        <>
            <View style={styles.line}>
                <Text style={[styles.label, styles.grow]}>Play every song at the same loudness</Text>
                <Switch
                    value={effects.normalize}
                    onValueChange={normalize => setAudioEffects({ normalize })}
                    trackColor={{ true: colors.accent }}
                    thumbColor={colors.text}
                />
            </View>
            <View style={styles.choices}>
                {TARGETS.map(target => {
                    const chosen = effects.targetLufs === target.value;
                    return (
                        <Pressable
                            key={target.value}
                            disabled={!effects.normalize}
                            onPress={() => setAudioEffects({ targetLufs: target.value })}
                            style={[styles.choice, chosen && styles.chosen, !effects.normalize && styles.dimmed]}
                        >
                            <Text style={[styles.choiceText, chosen && styles.chosenText]}>{target.label}</Text>
                        </Pressable>
                    );
                })}
            </View>
            <Text style={styles.note}>
                Your library is measured in the background, once per song. A song not measured yet is measured before it starts,
                which takes about a second. Quiet songs are only turned up as far as they can go without clipping.
            </Text>
            {backlog > 0 && (
                <Text style={styles.note}>
                    Measuring your library: {backlog.toLocaleString()} {backlog === 1 ? "song" : "songs"} left
                </Text>
            )}

            <View style={styles.line}>
                <Text style={styles.label}>Apply the equalizer</Text>
                <Switch
                    value={effects.enabled}
                    onValueChange={enabled => setAudioEffects({ enabled })}
                    trackColor={{ true: colors.accent }}
                    thumbColor={colors.text}
                />
            </View>

            <Labelled label="Preset">
                <Dropdown
                    label="Preset"
                    shown={preset ?? "Custom"}
                    options={PRESET_OPTIONS}
                    value={preset}
                    disabled={off}
                    onChange={name => {
                        const chosen = EQ_PRESETS.find(p => p.name === name);
                        if (chosen) setAudioEffects({ bands: [...chosen.bands] });
                    }}
                />
            </Labelled>
            <GainSlider label="Preamp" value={effects.preampDb} disabled={off} onChange={preampDb => setAudioEffects({ preampDb })} />
            <GainSlider label="Bass" value={effects.bassDb} disabled={off} onChange={bassDb => setAudioEffects({ bassDb })} />
            <GainSlider label="Treble" value={effects.trebleDb} disabled={off} onChange={trebleDb => setAudioEffects({ trebleDb })} />
            <Labelled
                label="Balance"
                value={effects.balance === 0 ? "Center" : `${Math.round(Math.abs(effects.balance) * 100)}% ${effects.balance < 0 ? "left" : "right"}`}
            >
                <Slider
                    label="Balance"
                    min={-1}
                    max={1}
                    step={0.05}
                    origin={0}
                    resetTo={0}
                    value={effects.balance}
                    disabled={off}
                    onChange={balance => setAudioEffects({ balance })}
                />
            </Labelled>
            <Labelled label="Stereo width" value={`${Math.round(effects.width * 100)}%`}>
                <Slider
                    label="Stereo width"
                    min={0}
                    max={2}
                    step={0.05}
                    origin={1}
                    resetTo={1}
                    value={effects.width}
                    disabled={off}
                    onChange={width => setAudioEffects({ width })}
                />
            </Labelled>
            <Text style={styles.note}>
                Double-tap a slider to put it back to the middle. Loud boosts are held under clipping by a limiter.
            </Text>
            <Button title="Reset" kind="secondary" onPress={() => setAudioEffects(flat(effects))} />
        </>
    );
}

const styles = StyleSheet.create({
    group: { gap: 4 },
    line: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 16 },
    grow: { flexShrink: 1 },
    label: { color: colors.text, fontSize: 15 },
    value: { color: colors.muted, fontSize: 14, fontVariant: ["tabular-nums"] },
    choices: { flexDirection: "row", gap: 8 },
    choice: {
        paddingVertical: 6,
        paddingHorizontal: 14,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: colors.border,
    },
    chosen: { borderColor: colors.accent, backgroundColor: colors.raised },
    dimmed: { opacity: 0.4 },
    choiceText: { color: colors.muted, fontSize: 14 },
    chosenText: { color: colors.accent, fontWeight: "600" },
    note: { color: colors.muted, fontSize: 13, lineHeight: 19 },
});
