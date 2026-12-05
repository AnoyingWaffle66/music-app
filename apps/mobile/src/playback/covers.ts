import { useEffect, useState } from "react";
import { Directory, File, Paths } from "expo-file-system";
import * as Core from "../../modules/music-core";
import { folderPath } from "../library/folder";
import { SMALL_COVER_SIZE } from "@music/api-client";
import { serverClient } from "../server/session";
import { Lane } from "./priority";

/**
 * Song covers, kept in the cache folder: read from the file by music-core
 * for songs in the music folder, else fetched from the server (which needs
 * this phone's token, so images can't load straight from it).
 */

// "covers" could hold covers cut off mid-download (they were written in
// place): it's dropped, and the new folder only ever holds complete files.
const dir = new Directory(Paths.cache, "covers-v2");
try {
    const old = new Directory(Paths.cache, "covers");
    if (old.exists) old.delete();
} catch {
    // Left for the system to clear with the rest of the cache.
}

/** How often, and how long apart, a cover that failed to download is tried again this session. */
const RETRIES = 3;
const RETRY_MS = 15_000;
/** Downloads at once, newest first; they wait while a song is being fetched for the player. */
const lane = new Lane(4, true);

/**
 * `small`: a thumbnail for list rows (a few KB from the server); `full`:
 * the whole cover, for the player and the lock screen.
 */
export type CoverVariant = "small" | "full";

/** The variant a cover shown `size` points across needs. */
export function coverVariant(size: number): CoverVariant {
    return size <= 120 ? "small" : "full";
}

/** Songs the server has no cover for, this session. */
const missing = new Set<string>();
const failures = new Map<string, number>();
/** By `<variant>:<track id>`. */
const inFlight = new Map<string, Promise<string | null>>();
/** Told the song whose cover arrived or changed. */
const listeners = new Set<(trackId: string) => void>();

function notify(trackId: string): void {
    listeners.forEach(listener => listener(trackId));
}

function coverFile(trackId: string, variant: CoverVariant = "full"): File {
    const name = trackId.replace(/[^A-Za-z0-9_-]/g, "_");
    return new File(dir, variant === "small" ? `${name}.s.img` : `${name}.img`);
}

function existing(file: File): string | null {
    return file.exists && file.size > 0 ? file.uri : null;
}

/** The cover's file uri if it's on the phone already (a full cover does for a small one). */
export function cachedCover(trackId: string, variant: CoverVariant = "full"): string | null {
    const full = existing(coverFile(trackId));
    if (full || variant === "full") return full;
    return existing(coverFile(trackId, "small"));
}

/** The cover embedded in (or beside) a song in the music folder. */
async function fromFolder(trackId: string, path: string): Promise<string | null> {
    const extracted = await Core.call<string | null>("artwork", { path });
    if (!extracted) {
        missing.add(trackId);
        return null;
    }
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    const file = coverFile(trackId);
    if (file.exists) file.delete();
    new File(`file://${extracted}`).copy(file);
    return file.uri;
}

async function download(trackId: string, variant: CoverVariant): Promise<string | null> {
    // Read from the song on the phone: no link to spare, so always the full cover.
    const path = folderPath(trackId);
    if (path) return fromFolder(trackId, path);

    const client = await serverClient();
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    const file = coverFile(trackId, variant);
    // Written beside the cover and moved into place when complete, so a cut-off download is never shown.
    const part = new File(dir, `${file.name}.part`);
    if (part.exists) part.delete();
    try {
        await File.downloadFileAsync(client.artworkUrl(trackId, variant === "small" ? SMALL_COVER_SIZE : undefined), part, {
            headers: client.authHeaders(),
            idempotent: true,
        });
        if (part.size === 0) {
            // An empty answer: the song has no cover.
            part.delete();
            missing.add(trackId);
            return null;
        }
        if (file.exists) file.delete();
        part.moveSync(file);
        return file.uri;
    } catch (error) {
        if (part.exists) part.delete();
        throw error;
    }
}

/** The cover's file uri, fetching it if needed; null when the song has none (or it can't be fetched now). */
export function ensureCover(trackId: string, variant: CoverVariant = "full"): Promise<string | null> {
    const have = cachedCover(trackId, variant);
    if (have) return Promise.resolve(have);
    if (missing.has(trackId)) return Promise.resolve(null);

    const key = `${variant}:${trackId}`;
    let pending = inFlight.get(key);
    if (!pending) {
        pending = lane
            .run(trackId, () => download(trackId, variant))
            .then(uri => {
                failures.delete(trackId);
                if (uri) notify(trackId);
                return uri;
            })
            .catch((error: unknown) => {
                if (/status: 404/.test(String(error))) {
                    missing.add(trackId);
                    return null;
                }
                // Busy or offline: shown songs ask again a little later.
                const count = (failures.get(trackId) ?? 0) + 1;
                failures.set(trackId, count);
                if (count <= RETRIES) setTimeout(() => notify(trackId), RETRY_MS * count);
                return null;
            })
            .finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
    }
    return pending;
}

/** Forget a song's cover (it was changed on another device). */
export function forgetCover(trackId: string): void {
    missing.delete(trackId);
    failures.delete(trackId);
    for (const variant of ["full", "small"] as const) {
        const file = coverFile(trackId, variant);
        if (file.exists) file.delete();
    }
    notify(trackId);
}

/**
 * The cover for `trackId`, loading it when shown and updating when it
 * arrives. While a full cover loads, a small one on the phone stands in.
 */
export function useCover(trackId: string | null | undefined, variant: CoverVariant = "full"): string | null {
    const [loaded, setLoaded] = useState<{ trackId: string; uri: string | null } | null>(null);
    /** Bumped when this song's cover arrives or changes (whoever fetched it). */
    const [version, setVersion] = useState(0);

    useEffect(() => {
        if (!trackId) return;
        const listener = (id: string) => {
            if (id === trackId) setVersion(v => v + 1);
        };
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    }, [trackId]);

    useEffect(() => {
        let alive = true;
        if (trackId) {
            void ensureCover(trackId, variant).then(uri => {
                if (alive) setLoaded({ trackId, uri });
            });
        }
        return () => {
            alive = false;
        };
    }, [trackId, variant, version]);

    if (!trackId) return null;
    return (loaded?.trackId === trackId ? loaded.uri : null) ?? cachedCover(trackId, variant) ?? cachedCover(trackId, "small");
}
