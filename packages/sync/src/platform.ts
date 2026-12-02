/**
 * What `@music/sync` needs from the app it runs in. The desktop passes
 * `localStorage` and `crypto.randomUUID`; the phone passes its own storage.
 */

/** Synchronous string storage, as `localStorage` is. */
export interface KeyValueStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export interface SyncPlatform {
    storage: KeyValueStorage;
    /** A new random UUID. */
    uuid: () => string;
    /** The queue of offline changes grew. */
    onOutboxChanged?: () => void;
}

let platform: SyncPlatform | null = null;

/** Call once at start, before anything else from this package. */
export function configureSync(value: SyncPlatform): void {
    platform = value;
}

export function syncPlatform(): SyncPlatform {
    if (!platform) throw new Error("@music/sync: call configureSync() first.");
    return platform;
}
