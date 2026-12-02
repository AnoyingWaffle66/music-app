import { useEffect, useState } from "react";
import { Directory, File, Paths } from "expo-file-system";
import { serverClient } from "../server/session";

/**
 * Song covers, fetched from the server (which needs this phone's token, so
 * images can't load straight from it) and kept in the cache folder.
 */

const dir = new Directory(Paths.cache, "covers");
/** Songs the server has no cover for, this session. */
const missing = new Set<string>();
const inFlight = new Map<string, Promise<string | null>>();
const listeners = new Set<() => void>();

function coverFile(trackId: string): File {
    return new File(dir, `${trackId.replace(/[^A-Za-z0-9_-]/g, "_")}.img`);
}

/** The cover's file uri if it's on the phone already. */
export function cachedCover(trackId: string): string | null {
    const file = coverFile(trackId);
    return file.exists && file.size > 0 ? file.uri : null;
}

/** The cover's file uri, fetching it if needed; null when the song has none. */
export function ensureCover(trackId: string): Promise<string | null> {
    const have = cachedCover(trackId);
    if (have) return Promise.resolve(have);
    if (missing.has(trackId)) return Promise.resolve(null);

    let pending = inFlight.get(trackId);
    if (!pending) {
        pending = (async () => {
            try {
                const client = await serverClient();
                if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
                const file = coverFile(trackId);
                await File.downloadFileAsync(client.artworkUrl(trackId), file, {
                    headers: client.authHeaders(),
                    idempotent: true,
                });
                if (file.size === 0) {
                    // An empty answer: the song has no cover.
                    file.delete();
                    missing.add(trackId);
                    return null;
                }
                return file.uri;
            } catch (error) {
                // No cover (404) or offline: try again next session.
                const file = coverFile(trackId);
                if (file.exists) file.delete();
                if (!/network|offline|connect/i.test(String(error))) missing.add(trackId);
                return null;
            }
        })().finally(() => inFlight.delete(trackId));
        inFlight.set(trackId, pending);
    }
    return pending;
}

/** Forget covers (a song's cover was changed on another device). */
export function forgetCover(trackId: string): void {
    missing.delete(trackId);
    const file = coverFile(trackId);
    if (file.exists) file.delete();
    listeners.forEach(listener => listener());
}

/** The cover for `trackId`, loading it when shown. */
export function useCover(trackId: string | null | undefined): string | null {
    const [loaded, setLoaded] = useState<{
        trackId: string;
        uri: string | null;
    } | null>(null);
    const [version, setVersion] = useState(0);

    useEffect(() => {
        const listener = () => setVersion(v => v + 1);
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    }, []);

    useEffect(() => {
        let alive = true;
        if (trackId) {
            void ensureCover(trackId).then(uri => {
                if (alive) setLoaded({ trackId, uri });
            });
        }
        return () => {
            alive = false;
        };
    }, [trackId, version]);

    if (!trackId) return null;
    return loaded?.trackId === trackId ? loaded.uri : cachedCover(trackId);
}
