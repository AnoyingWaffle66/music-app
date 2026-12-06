import type { Collections } from "@music/api-client";
import type { Playlist } from "@music/shared-types";
import { configureSync, type KeyValueStorage } from "../platform";

/** In-memory `localStorage`; `failWrites` makes setItem throw like a full disk. */
export class MemoryStorage implements KeyValueStorage {
    readonly items = new Map<string, string>();
    failWrites = false;

    getItem(key: string): string | null {
        return this.items.get(key) ?? null;
    }

    setItem(key: string, value: string): void {
        if (this.failWrites) throw new Error("QuotaExceededError");
        this.items.set(key, value);
    }

    removeItem(key: string): void {
        if (this.failWrites) throw new Error("QuotaExceededError");
        this.items.delete(key);
    }
}

/** Configures the package with fresh storage and counting uuids. */
export function setupPlatform(onOutboxChanged?: () => void) {
    const storage = new MemoryStorage();
    let n = 0;
    configureSync({ storage, uuid: () => `uuid-${++n}`, onOutboxChanged });
    return storage;
}

export function playlist(id: string, entries: [string, string][] = [], fields: Partial<Playlist> = {}): Playlist {
    return {
        id,
        ownerId: "server",
        name: id,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        entries: entries.map(([entryId, trackId]) => ({ entryId, trackId, addedAt: "2026-01-01T00:00:00.000Z" })),
        ...fields,
    };
}

export function collections(playlists: Playlist[] = [], likes: [string, string][] = []): Collections {
    return { playlists, likes: likes.map(([trackId, likedAt]) => ({ trackId, likedAt })) };
}
