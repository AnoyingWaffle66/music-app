import type { SongQuality } from '@music/api-client';
import type { PlaybackSource } from '@music/shared-types';

const STORAGE_KEY = 'music-player-settings';

export const CARD_POSITIONS = [
    'top-left', 'top', 'top-right',
    'left', 'center', 'right',
    'bottom-left', 'bottom', 'bottom-right',
] as const;

export type CardPosition = (typeof CARD_POSITIONS)[number];

export const BOUNCE_SPEEDS = ['slow', 'medium', 'fast'] as const;
export type BounceSpeed = (typeof BOUNCE_SPEEDS)[number];

/** How the "Now Playing" card on the Player page looks while idle. */
export interface IdleCardSettings {
    hideCard: boolean;
    // The blurred, darkened cover-art background.
    unblurBackground: boolean;
    undimBackground: boolean;
    position: CardPosition;
    // Bounce around the page like a DVD logo instead of sitting at `position`.
    bounce: boolean;
    bounceSpeed: BounceSpeed;
    // The simplified card: each hides one part.
    hideCover: boolean;
    hideTitle: boolean;
    hideArtist: boolean;
    hideSource: boolean;
    hideControls: boolean;
    hideProgress: boolean;
}

export const DEFAULT_IDLE_CARD: IdleCardSettings = {
    hideCard: false,
    unblurBackground: false,
    undimBackground: false,
    position: 'center',
    bounce: false,
    bounceSpeed: 'medium',
    hideCover: false,
    hideTitle: false,
    hideArtist: false,
    hideSource: false,
    hideControls: false,
    hideProgress: false,
};

function isIdleCardSettings(value: unknown): value is IdleCardSettings {
    if (value === null || typeof value !== 'object') return false;

    const card = value as Record<string, unknown>;

    return (
        (Object.keys(DEFAULT_IDLE_CARD) as (keyof IdleCardSettings)[]).every(key => {
            if (key === 'position') return CARD_POSITIONS.includes(card.position as CardPosition);
            if (key === 'bounceSpeed') return BOUNCE_SPEEDS.includes(card.bounceSpeed as BounceSpeed);
            return typeof card[key] === 'boolean';
        })
    );
}

export const VISUALIZER_STYLES = ['bars', 'mirrored', 'wave', 'radial'] as const;
export type VisualizerStyle = (typeof VISUALIZER_STYLES)[number];

export const VISUALIZER_COLORS = ['accent', 'artwork'] as const;
export type VisualizerColor = (typeof VISUALIZER_COLORS)[number];

export const VISUALIZER_BAR_COUNTS = [32, 64, 96] as const;
export type VisualizerBarCount = (typeof VISUALIZER_BAR_COUNTS)[number];

export const COVER_SPIN_DIRECTIONS = ['clockwise', 'counterclockwise'] as const;
export type CoverSpinDirection = (typeof COVER_SPIN_DIRECTIONS)[number];

/** Seconds per full turn of the spinning cover (lower is faster). */
export const COVER_SPIN_SECONDS_MIN = 2;
export const COVER_SPIN_SECONDS_MAX = 30;

export const VISUALIZER_SENSITIVITY_MIN = 0.25;
export const VISUALIZER_SENSITIVITY_MAX = 2;
export const VISUALIZER_SMOOTHING_MAX = 0.95;

/** How the audio visualizer looks (on its page and in idle mode). */
export interface VisualizerSettings {
    style: VisualizerStyle;
    color: VisualizerColor;
    barCount: VisualizerBarCount;
    /** Multiplies the levels; 1 is neutral. */
    sensitivity: number;
    /** How slowly levels fall, 0 (instant) to VISUALIZER_SMOOTHING_MAX. */
    smoothing: number;
    /** Radial style: the cover in the ring spins while playing. */
    spinCover: boolean;
    spinDirection: CoverSpinDirection;
    /** Seconds per turn, COVER_SPIN_SECONDS_MIN to COVER_SPIN_SECONDS_MAX. */
    spinSeconds: number;
    /** Radial style: the cover in the ring is drawn as a vinyl record. */
    vinylCover: boolean;
}

export const DEFAULT_VISUALIZER: VisualizerSettings = {
    style: 'bars',
    color: 'artwork',
    barCount: 64,
    sensitivity: 1,
    smoothing: 0.8,
    spinCover: false,
    spinDirection: 'counterclockwise',
    spinSeconds: 15,
    vinylCover: false,
};

export const IDLE_VISUALIZER_SIZES = ['small', 'large'] as const;
export type IdleVisualizerSize = (typeof IDLE_VISUALIZER_SIZES)[number];

/** The visualizer on the Player page while idle. */
export interface IdleVisualizerSettings {
    enabled: boolean;
    /** Small leaves room for a square card; large fills the page and hides it. */
    size: IdleVisualizerSize;
}

export const DEFAULT_IDLE_VISUALIZER: IdleVisualizerSettings = {
    enabled: false,
    size: 'small',
};

function isVisualizerSettings(value: unknown): value is VisualizerSettings {
    if (value === null || typeof value !== 'object') return false;

    const v = value as Record<string, unknown>;

    return (
        VISUALIZER_STYLES.includes(v.style as VisualizerStyle) &&
        VISUALIZER_COLORS.includes(v.color as VisualizerColor) &&
        VISUALIZER_BAR_COUNTS.includes(v.barCount as VisualizerBarCount) &&
        typeof v.sensitivity === 'number' &&
        v.sensitivity >= VISUALIZER_SENSITIVITY_MIN &&
        v.sensitivity <= VISUALIZER_SENSITIVITY_MAX &&
        typeof v.smoothing === 'number' &&
        v.smoothing >= 0 &&
        v.smoothing <= VISUALIZER_SMOOTHING_MAX &&
        typeof v.spinCover === 'boolean' &&
        COVER_SPIN_DIRECTIONS.includes(v.spinDirection as CoverSpinDirection) &&
        typeof v.spinSeconds === 'number' &&
        v.spinSeconds >= COVER_SPIN_SECONDS_MIN &&
        v.spinSeconds <= COVER_SPIN_SECONDS_MAX &&
        typeof v.vinylCover === 'boolean'
    );
}

function isIdleVisualizerSettings(value: unknown): value is IdleVisualizerSettings {
    if (value === null || typeof value !== 'object') return false;

    const v = value as Record<string, unknown>;

    return (
        typeof v.enabled === 'boolean' &&
        IDLE_VISUALIZER_SIZES.includes(v.size as IdleVisualizerSize)
    );
}

/**
 * The user's server: their account on a Linux machine, reached over SSH.
 * Secrets aren't here: this device's SSH key and its server token are in
 * the OS credential store.
 */
/** Centre frequencies of the graphic EQ's bands, in Hz. Matches the player's. */
export const EQ_BANDS_HZ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;

/** The most any gain setting boosts or cuts, in dB. */
export const EQ_GAIN_DB_MAX = 12;

/** Normalization targets offered, in LUFS. */
export const LOUDNESS_TARGETS = [-18, -14, -11] as const;
export type LoudnessTarget = (typeof LOUDNESS_TARGETS)[number];

/** Settings > Equalizer. Sent to the player as they are (see effects.rs). */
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
    { name: 'Flat', bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    { name: 'Bass boost', bands: [6, 5, 4, 2, 0.5, 0, 0, 0, 0, 0] },
    { name: 'Treble boost', bands: [0, 0, 0, 0, 0, 0.5, 2, 4, 5, 6] },
    { name: 'Vocal', bands: [-2, -2, -1, 0, 2, 3.5, 3.5, 2, 0, -1] },
    { name: 'Rock', bands: [4.5, 3.5, 2, 0, -1, -1, 0.5, 2.5, 3.5, 4] },
    { name: 'Pop', bands: [-1, 0, 1.5, 3, 4, 3, 1.5, 0, -0.5, -1] },
    { name: 'Jazz', bands: [3, 2, 1, 1.5, -1.5, -1.5, 0, 1, 2, 3] },
    { name: 'Classical', bands: [3.5, 3, 2, 1, -1, -1, 0, 2, 3, 3.5] },
    { name: 'Electronic', bands: [4.5, 4, 1, 0, -2, 1.5, 0.5, 1, 4, 5] },
    { name: 'Loudness', bands: [5, 4, 2, 0, -1, 0, 0, 1, 4, 5] },
];

function isAudioEffectsSettings(value: unknown): value is AudioEffectsSettings {
    if (value === null || typeof value !== 'object') return false;

    const effects = value as Record<string, unknown>;
    const inRange = (key: string, min: number, max: number) => {
        const number = effects[key];
        return typeof number === 'number' && Number.isFinite(number) && number >= min && number <= max;
    };
    const gain = (number: unknown) =>
        typeof number === 'number' && Number.isFinite(number) && Math.abs(number) <= EQ_GAIN_DB_MAX;

    return (
        typeof effects.enabled === 'boolean' &&
        gain(effects.preampDb) &&
        gain(effects.bassDb) &&
        gain(effects.trebleDb) &&
        Array.isArray(effects.bands) &&
        effects.bands.length === EQ_BANDS_HZ.length &&
        effects.bands.every(gain) &&
        inRange('balance', -1, 1) &&
        inRange('width', 0, 2) &&
        typeof effects.normalize === 'boolean' &&
        LOUDNESS_TARGETS.includes(effects.targetLufs as LoudnessTarget)
    );
}

export interface ServerConnection {
    /** Address: a Tailscale name, hostname or IP. */
    host: string;
    port: number;
    /** The account on that machine. */
    user: string;
    /** The machine's SSH identity, remembered at setup; a change is refused. */
    hostKey: string;
    serverId: string;
    /** The server's name when it was last reached. */
    serverName: string;
    /** This device's id on the server. */
    deviceId: string;
}

function isServerConnection(value: unknown): value is ServerConnection {
    if (value === null || typeof value !== 'object') return false;

    const v = value as Record<string, unknown>;

    return (
        typeof v.host === 'string' &&
        typeof v.port === 'number' &&
        typeof v.user === 'string' &&
        typeof v.hostKey === 'string' &&
        typeof v.serverId === 'string' &&
        typeof v.serverName === 'string' &&
        typeof v.deviceId === 'string'
    );
}

const QUEUE_STORAGE_KEY = 'music-player-queue';

export interface UserSettings {
    musicFolder: string | null;
    currentTrackUri: string | null;
    positionSeconds: number;
    volume: number;

    // Priority ("Add to queue") tracks, stored by URI and matched against the
    // library on restore. Duplicates are allowed.
    priorityQueueUris: string[];
    // The main-queue track to resume from. Differs from currentTrackUri while
    // a priority track is playing.
    mainTrackUri: string | null;
    // Index of mainTrackUri in the saved queue. Disambiguates duplicates (a
    // playlist may hold the same track twice); null in older settings.
    mainQueueIndex: number | null;
    playingFromPriority: boolean;
    // Whether the main queue is shuffled. The shuffled order itself lives in
    // the queue snapshot.
    shuffle: boolean;
    // The Client ID of the user's own Spotify developer app (for imports).
    spotifyClientId: string | null;
    // Whether the Player page hides the sidebar and bottom bar during
    // playback after idleHideSeconds without mouse/keyboard input.
    idleHideEnabled: boolean;
    idleHideSeconds: number;
    idleCard: IdleCardSettings;
    idleVisualizer: IdleVisualizerSettings;
    visualizer: VisualizerSettings;
    // Whether the sidebar links to the Visualizer page.
    showVisualizerPage: boolean;
    // Downloads made here (no server connected) are paused: kept across restarts.
    downloadsPaused: boolean;
    // The user's server, or null when this device has none. With one, the
    // library is the server's (and this device's songs sync to it).
    server: ServerConnection | null;
    // Syncing with this person's other devices on the same network, with
    // no server (Settings > Sync devices). Never on together with a server.
    peer: boolean;
    // The library moved from peer sync to the server: this device keeps
    // answering the other devices until each has heard (see move-to-server.ts).
    peerMoved: boolean;
    // Playlists (and "liked" for Liked Songs) whose songs are kept on this
    // device, to play without a connection.
    downloadedPlaylists: string[];
    // Single songs kept on this device, to play without a connection.
    keptSongs: string[];
    // The most the cache of played server songs may hold, in MB; null lets
    // the app choose from the free disk space.
    cacheLimitMb: number | null;
    // Server songs as they are, or smaller (128 kbps) copies that download
    // faster over a slow link.
    songQuality: SongQuality;
    // Start over at the end of the queue.
    looping: boolean;
    // Play the current song over and over.
    repeatOne: boolean;
    audioEffects: AudioEffectsSettings;
}

/** The cache sizes offered in Settings, in MB (besides automatic). */
export const CACHE_LIMITS_MB = [256, 512, 1024, 2048, 5120, 10240] as const;

export const IDLE_HIDE_MIN_SECONDS = 1;
export const IDLE_HIDE_MAX_SECONDS = 3600;

const DEFAULTS: UserSettings = {
    musicFolder: null,
    currentTrackUri: null,
    positionSeconds: 0,
    volume: 0.05,
    priorityQueueUris: [],
    mainTrackUri: null,
    mainQueueIndex: null,
    playingFromPriority: false,
    shuffle: false,
    spotifyClientId: null,
    idleHideEnabled: true,
    idleHideSeconds: 10,
    idleCard: DEFAULT_IDLE_CARD,
    idleVisualizer: DEFAULT_IDLE_VISUALIZER,
    visualizer: DEFAULT_VISUALIZER,
    showVisualizerPage: true,
    downloadsPaused: false,
    server: null,
    peer: false,
    peerMoved: false,
    downloadedPlaylists: [],
    keptSongs: [],
    cacheLimitMb: null,
    songQuality: 'original',
    looping: true,
    repeatOne: false,
    audioEffects: DEFAULT_AUDIO_EFFECTS,
};

function isUserSettings(value: unknown): value is UserSettings {
    if (value === null || typeof value !== 'object') {
        return false;
    }

    const settings = value as Record<string, unknown>;

    return (
        (settings.musicFolder === null ||
            typeof settings.musicFolder === 'string') &&
        (settings.currentTrackUri === null ||
            typeof settings.currentTrackUri === 'string') &&
        typeof settings.positionSeconds === 'number' &&
        Number.isFinite(settings.positionSeconds) &&
        typeof settings.volume === 'number' &&
        Number.isFinite(settings.volume) &&
        Array.isArray(settings.priorityQueueUris) &&
        settings.priorityQueueUris.every(uri => typeof uri === 'string') &&
        (settings.mainTrackUri === null ||
            typeof settings.mainTrackUri === 'string') &&
        (settings.mainQueueIndex === null ||
            (typeof settings.mainQueueIndex === 'number' &&
                Number.isInteger(settings.mainQueueIndex))) &&
        typeof settings.playingFromPriority === 'boolean' &&
        typeof settings.shuffle === 'boolean' &&
        (settings.spotifyClientId === null ||
            typeof settings.spotifyClientId === 'string') &&
        typeof settings.idleHideEnabled === 'boolean' &&
        typeof settings.idleHideSeconds === 'number' &&
        Number.isInteger(settings.idleHideSeconds) &&
        settings.idleHideSeconds >= IDLE_HIDE_MIN_SECONDS &&
        settings.idleHideSeconds <= IDLE_HIDE_MAX_SECONDS &&
        isIdleCardSettings(settings.idleCard) &&
        isIdleVisualizerSettings(settings.idleVisualizer) &&
        isVisualizerSettings(settings.visualizer) &&
        typeof settings.showVisualizerPage === 'boolean' &&
        typeof settings.downloadsPaused === 'boolean' &&
        (settings.server === null || isServerConnection(settings.server)) &&
        typeof settings.peer === 'boolean' &&
        typeof settings.peerMoved === 'boolean' &&
        Array.isArray(settings.downloadedPlaylists) &&
        settings.downloadedPlaylists.every(id => typeof id === 'string') &&
        Array.isArray(settings.keptSongs) &&
        settings.keptSongs.every(id => typeof id === 'string') &&
        (settings.cacheLimitMb === null ||
            (typeof settings.cacheLimitMb === 'number' &&
                Number.isFinite(settings.cacheLimitMb) &&
                settings.cacheLimitMb > 0)) &&
        (settings.songQuality === 'original' || settings.songQuality === 'small') &&
        typeof settings.looping === 'boolean' &&
        typeof settings.repeatOne === 'boolean' &&
        isAudioEffectsSettings(settings.audioEffects)
    );
}

// Parsed once and kept in memory; localStorage is only written, never re-read,
// after the first load. Nothing else writes STORAGE_KEY, so this stays in sync.
let cached: UserSettings | null = null;

function readFromStorage(): UserSettings {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);

        if (!raw) {
            return { ...DEFAULTS };
        }

        // Fill in defaults first so settings saved by older versions (which
        // lack newer fields) still validate instead of being discarded.
        const stored = JSON.parse(raw);
        const parsed = {
            ...DEFAULTS,
            ...stored,
            idleCard: { ...DEFAULT_IDLE_CARD, ...stored?.idleCard },
            idleVisualizer: { ...DEFAULT_IDLE_VISUALIZER, ...stored?.idleVisualizer },
            visualizer: { ...DEFAULT_VISUALIZER, ...stored?.visualizer },
            // A server paired the old way (by address and code) can't be
            // reached any more: set it up again over SSH. Dropped on its own
            // so the other settings survive.
            server: isServerConnection(stored?.server) ? stored.server : null,
        };
        // Equalizer settings that don't make sense are reset on their own,
        // so the other settings survive.
        const audioEffects = { ...DEFAULT_AUDIO_EFFECTS, ...stored?.audioEffects };
        parsed.audioEffects = isAudioEffectsSettings(audioEffects) ? audioEffects : DEFAULT_AUDIO_EFFECTS;

        if (isUserSettings(parsed)) {
            return parsed;
        }
    } catch {
        // Corrupt or unreadable storage → fall back to defaults.
    }

    return { ...DEFAULTS };
}

function current(): UserSettings {
    cached ??= readFromStorage();
    return cached;
}

/** Returns a copy, so callers can't mutate the cache. */
export function loadSettings(): UserSettings {
    const settings = current();

    return {
        ...settings,
        priorityQueueUris: [...settings.priorityQueueUris],
        idleCard: { ...settings.idleCard },
        idleVisualizer: { ...settings.idleVisualizer },
        visualizer: { ...settings.visualizer },
        audioEffects: { ...settings.audioEffects, bands: [...settings.audioEffects.bands] },
        server: settings.server ? { ...settings.server } : null,
        downloadedPlaylists: [...settings.downloadedPlaylists],
        keptSongs: [...settings.keptSongs],
    };
}

export function saveSettings(settings: UserSettings): void {
    cached = settings;

    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
        // Storage quota exceeded or otherwise unavailable → ignore.
    }
}

export function mergeSettings(partial: Partial<UserSettings>): void {
    saveSettings({
        ...current(),
        ...partial,
    });
}

// ------------------------------------------------------------
// Queue snapshot
// ------------------------------------------------------------

/**
 * The main queue as it was last played. Kept under its own key because it can
 * hold thousands of ids and only changes when a new source is played, while
 * the settings above are rewritten every few seconds during playback.
 *
 * A snapshot (rather than just the source) restores the queue exactly even if
 * the playlist was edited after it started playing.
 */
export interface QueueSnapshot {
    source: PlaybackSource | null;
    /** The main queue in its original (unshuffled) order. */
    trackIds: string[];
    /**
     * The shuffled play order as indices into `trackIds`, or null/absent when
     * not shuffled (absent in snapshots saved before shuffle existed).
     */
    shuffleOrder?: number[] | null;
}

const SOURCE_KINDS = new Set(['library', 'search', 'playlist', 'liked', 'history']);

function isPlaybackSource(value: unknown): value is PlaybackSource {
    if (value === null || typeof value !== 'object') return false;

    const source = value as Record<string, unknown>;

    return (
        typeof source.kind === 'string' &&
        SOURCE_KINDS.has(source.kind) &&
        typeof source.name === 'string' &&
        (source.id === undefined || typeof source.id === 'string')
    );
}

function isQueueSnapshot(value: unknown): value is QueueSnapshot {
    if (value === null || typeof value !== 'object') return false;

    const snapshot = value as Record<string, unknown>;

    return (
        (snapshot.source === null || isPlaybackSource(snapshot.source)) &&
        Array.isArray(snapshot.trackIds) &&
        snapshot.trackIds.every(id => typeof id === 'string') &&
        (snapshot.shuffleOrder === undefined ||
            snapshot.shuffleOrder === null ||
            (Array.isArray(snapshot.shuffleOrder) &&
                snapshot.shuffleOrder.every(i => Number.isInteger(i))))
    );
}

/** Returns null when no snapshot was saved (e.g. settings from before playlists). */
export function loadQueueSnapshot(): QueueSnapshot | null {
    try {
        const raw = localStorage.getItem(QUEUE_STORAGE_KEY);

        if (!raw) return null;

        const parsed: unknown = JSON.parse(raw);

        return isQueueSnapshot(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function saveQueueSnapshot(snapshot: QueueSnapshot): void {
    try {
        localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
        // Storage quota exceeded or otherwise unavailable → ignore.
    }
}

/** Whether this device has a server (whose library it then uses). */
export function hasServer(): boolean {
    return current().server !== null;
}
