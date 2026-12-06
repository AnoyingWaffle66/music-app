import type { Playlist, Track } from "@music/shared-types";
import type { UseBoundStore, StoreApi } from "zustand";

let n = 0;

export function track(fields: Partial<Track> = {}): Track {
    n++;
    const id = fields.id ?? `t${n}`;
    return { id, title: `Song ${id}`, sourceId: "local", uri: `/music/${id}.mp3`, ...fields };
}

export function playlist(id: string, trackIds: string[] = [], fields: Partial<Playlist> = {}): Playlist {
    return {
        id,
        ownerId: "local",
        name: id,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        entries: trackIds.map((trackId, i) => ({ entryId: `${id}-e${i}`, trackId, addedAt: "2026-01-01T00:00:00.000Z" })),
        ...fields,
    };
}

/** Puts a zustand store back to its initial state. */
export function resetStore<T>(store: UseBoundStore<StoreApi<T>>): void {
    store.setState(store.getInitialState(), true);
}

/** Waits for pending promises (and React effects that follow them). */
export async function flush(times = 5): Promise<void> {
    for (let i = 0; i < times; i++) await Promise.resolve();
}
