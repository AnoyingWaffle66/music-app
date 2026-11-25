const STORAGE_KEY = 'music-player-settings';

export interface UserSettings {
    musicFolder: string | null;
    currentTrackUri: string | null;
    positionSeconds: number;
    volume: number;
}

const DEFAULTS: UserSettings = {
    musicFolder: null,
    currentTrackUri: null,
    positionSeconds: 0,
    volume: 0.05,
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
        Number.isFinite(settings.volume)
    );
}

export function loadSettings(): UserSettings {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);

        if (!raw) {
            return { ...DEFAULTS };
        }

        const parsed = JSON.parse(raw);

        if (isUserSettings(parsed)) {
            return parsed;
        }
    } catch {
        // Corrupt or unreadable storage → fall back to defaults.
    }

    return { ...DEFAULTS };
}

export function saveSettings(settings: UserSettings): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
        // Storage quota exceeded or otherwise unavailable → ignore.
    }
}

export function mergeSettings(partial: Partial<UserSettings>): void {
    saveSettings({
        ...loadSettings(),
        ...partial,
    });
}
