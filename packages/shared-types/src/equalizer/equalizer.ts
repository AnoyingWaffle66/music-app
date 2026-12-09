/**
 * Settings > Equalizer, the same on the desktop and the phone: sent to the
 * player as they are (crates/music-audio's EffectsSettings).
 */

/** Centre frequencies of the graphic EQ's bands, in Hz. Matches the player's. */
export const EQ_BANDS_HZ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;

/** The most any gain setting boosts or cuts, in dB. */
export const EQ_GAIN_DB_MAX = 12;

/** Normalization targets offered, in LUFS. */
export const LOUDNESS_TARGETS = [-18, -14, -11] as const;
export type LoudnessTarget = (typeof LOUDNESS_TARGETS)[number];

export interface AudioEffectsSettings {
    // Whether the EQ, preamp, balance and width apply. Normalization has its own switch.
    enabled: boolean;
    preampDb: number;
    bassDb: number;
    trebleDb: number;
    // Gains at EQ_BANDS_HZ, in dB.
    bands: number[];
    // -1 (left only) to 1 (right only).
    balance: number;
    // 0 (mono) to 2 (twice as wide); 1 leaves it as it is.
    width: number;
    // Bring every song to targetLufs, measured the first time it plays.
    normalize: boolean;
    targetLufs: LoudnessTarget;
}

export const DEFAULT_AUDIO_EFFECTS: AudioEffectsSettings = {
    enabled: true,
    preampDb: 0,
    bassDb: 0,
    trebleDb: 0,
    bands: EQ_BANDS_HZ.map(() => 0),
    balance: 0,
    width: 1,
    normalize: false,
    targetLufs: -14,
};

/** Graphic EQ presets: gains at EQ_BANDS_HZ. */
export const EQ_PRESETS: { name: string; bands: number[] }[] = [
    { name: "Flat", bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    { name: "Bass boost", bands: [6, 5, 4, 2, 0.5, 0, 0, 0, 0, 0] },
    { name: "Treble boost", bands: [0, 0, 0, 0, 0, 0.5, 2, 4, 5, 6] },
    { name: "Vocal", bands: [-2, -2, -1, 0, 2, 3.5, 3.5, 2, 0, -1] },
    { name: "Rock", bands: [4.5, 3.5, 2, 0, -1, -1, 0.5, 2.5, 3.5, 4] },
    { name: "Pop", bands: [-1, 0, 1.5, 3, 4, 3, 1.5, 0, -0.5, -1] },
    { name: "Jazz", bands: [3, 2, 1, 1.5, -1.5, -1.5, 0, 1, 2, 3] },
    { name: "Classical", bands: [3.5, 3, 2, 1, -1, -1, 0, 2, 3, 3.5] },
    { name: "Electronic", bands: [4.5, 4, 1, 0, -2, 1.5, 0.5, 1, 4, 5] },
    { name: "Loudness", bands: [5, 4, 2, 0, -1, 0, 0, 1, 4, 5] },
];

export function isAudioEffectsSettings(value: unknown): value is AudioEffectsSettings {
    if (value === null || typeof value !== "object") return false;

    const effects = value as Record<string, unknown>;
    const inRange = (key: string, min: number, max: number) => {
        const number = effects[key];
        return typeof number === "number" && Number.isFinite(number) && number >= min && number <= max;
    };
    const gain = (number: unknown) =>
        typeof number === "number" && Number.isFinite(number) && Math.abs(number) <= EQ_GAIN_DB_MAX;

    return (
        typeof effects.enabled === "boolean" &&
        gain(effects.preampDb) &&
        gain(effects.bassDb) &&
        gain(effects.trebleDb) &&
        Array.isArray(effects.bands) &&
        effects.bands.length === EQ_BANDS_HZ.length &&
        effects.bands.every(gain) &&
        inRange("balance", -1, 1) &&
        inRange("width", 0, 2) &&
        typeof effects.normalize === "boolean" &&
        LOUDNESS_TARGETS.includes(effects.targetLufs as LoudnessTarget)
    );
}

