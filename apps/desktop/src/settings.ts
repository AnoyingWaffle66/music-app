import type { PlaybackSource } from '@music/shared-types';

const STORAGE_KEY = 'music-player-settings';

export const CARD_POSITIONS = [
    'top-left', 'top', 'top-right',
    'left', 'center', 'right',
    'bottom-left', 'bottom', 'bottom-right',
] as const;

export type CardPosition = (typeof CARD_POSITIONS)[number];

/** How the "Now Playing" card on the Player page looks while idle. */
export interface IdleCardSettings {
    hideCard: boolean;
    // The blurred, darkened cover-art background.
    unblurBackground: boolean;
    undimBackground: boolean;
    position: CardPosition;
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
        (Object.keys(DEFAULT_IDLE_CARD) as (keyof IdleCardSettings)[]).every(key =>
            key === 'position'
                ? CARD_POSITIONS.includes(card.position as CardPosition)
                : typeof card[key] === 'boolean'
        )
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
}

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
        isIdleCardSettings(settings.idleCard)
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
        };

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

const SOURCE_KINDS = new Set(['library', 'search', 'playlist', 'liked']);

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
