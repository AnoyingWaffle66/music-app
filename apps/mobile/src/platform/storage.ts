import Storage from "expo-sqlite/kv-store";
import { randomUUID } from "expo-crypto";
import { configureSync, type KeyValueStorage } from "@music/sync";

/**
 * Synchronous key-value storage (SQLite-backed), shaped like `localStorage`
 * so the shared sync code can use it as the desktop uses `localStorage`.
 */
export const storage: KeyValueStorage = {
    getItem: key => Storage.getItemSync(key),
    setItem: (key, value) => Storage.setItemSync(key, value),
    removeItem: key => {
        Storage.removeItemSync(key);
    },
};

export function readJson<T>(key: string, fallback: T): T {
    try {
        const raw = storage.getItem(key);
        return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
        return fallback;
    }
}

export function writeJson(key: string, value: unknown): void {
    try {
        storage.setItem(key, JSON.stringify(value));
    } catch (error) {
        console.warn(`Couldn't save ${key}: ${error}`);
    }
}

const outboxListeners = new Set<() => void>();

/** Called when offline changes are queued. Returns an unsubscribe. */
export function onOutboxChanged(listener: () => void): () => void {
    outboxListeners.add(listener);
    return () => outboxListeners.delete(listener);
}

configureSync({
    storage,
    uuid: () => randomUUID(),
    onOutboxChanged: () => outboxListeners.forEach(listener => listener()),
});
