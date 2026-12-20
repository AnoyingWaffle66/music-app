import { describe, expect, it } from "vitest";
import { DEFAULT_AUDIO_EFFECTS, EQ_BANDS_HZ, EQ_GAIN_DB_MAX, EQ_PRESETS, isAudioEffectsSettings, LOUDNESS_TARGETS } from "./equalizer";

describe("equalizer settings", () => {
    it("has valid defaults: flat, untouched and not normalized", () => {
        expect(isAudioEffectsSettings(DEFAULT_AUDIO_EFFECTS)).toBe(true);
        expect(DEFAULT_AUDIO_EFFECTS.bands).toEqual(EQ_BANDS_HZ.map(() => 0));
        expect(DEFAULT_AUDIO_EFFECTS).toMatchObject({ preampDb: 0, balance: 0, width: 1, normalize: false });
        expect(LOUDNESS_TARGETS).toContain(DEFAULT_AUDIO_EFFECTS.targetLufs);
    });

    it("has presets with a gain for every band, in range, starting with Flat", () => {
        expect(EQ_PRESETS[0]).toEqual({ name: "Flat", bands: DEFAULT_AUDIO_EFFECTS.bands });
        expect(new Set(EQ_PRESETS.map(preset => preset.name)).size).toBe(EQ_PRESETS.length);
        for (const preset of EQ_PRESETS) {
            expect(isAudioEffectsSettings({ ...DEFAULT_AUDIO_EFFECTS, bands: preset.bands }), preset.name).toBe(true);
        }
    });

    it("accepts the extremes of every range", () => {
        const extremes = {
            ...DEFAULT_AUDIO_EFFECTS,
            enabled: false,
            preampDb: -EQ_GAIN_DB_MAX,
            bassDb: EQ_GAIN_DB_MAX,
            trebleDb: -EQ_GAIN_DB_MAX,
            bands: EQ_BANDS_HZ.map((_, i) => (i % 2 ? EQ_GAIN_DB_MAX : -EQ_GAIN_DB_MAX)),
            balance: -1,
            width: 2,
            normalize: true,
            targetLufs: -18,
        };
        expect(isAudioEffectsSettings(extremes)).toBe(true);
        expect(isAudioEffectsSettings({ ...extremes, balance: 1, width: 0, targetLufs: -11 })).toBe(true);
    });

    it.each([
        ["null", null],
        ["a number", 3],
        ["enabled not a boolean", { enabled: "yes" }],
        ["too much preamp", { preampDb: EQ_GAIN_DB_MAX + 0.1 }],
        ["a bass cut too deep", { bassDb: -EQ_GAIN_DB_MAX - 1 }],
        ["treble that isn't a number", { trebleDb: "3" }],
        ["infinite treble", { trebleDb: Infinity }],
        ["bands that aren't a list", { bands: {} }],
        ["too few bands", { bands: [0, 0, 0] }],
        ["a band out of range", { bands: EQ_BANDS_HZ.map((_, i) => (i === 4 ? 13 : 0)) }],
        ["a NaN band", { bands: EQ_BANDS_HZ.map((_, i) => (i === 0 ? NaN : 0)) }],
        ["balance past the right", { balance: 1.5 }],
        ["balance missing", { balance: undefined }],
        ["negative width", { width: -0.1 }],
        ["width past double", { width: 2.5 }],
        ["NaN width", { width: NaN }],
        ["normalize not a boolean", { normalize: 1 }],
        ["a loudness target not offered", { targetLufs: -16 }],
    ])("rejects %s", (_, change) => {
        const value = change !== null && typeof change === "object" ? { ...DEFAULT_AUDIO_EFFECTS, ...change } : change;
        expect(isAudioEffectsSettings(value)).toBe(false);
    });
});
