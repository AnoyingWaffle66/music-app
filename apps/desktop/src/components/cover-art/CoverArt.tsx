
import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import "./CoverArt.css";

// Built once and shared by every placeholder. The background gradient lives
// in CSS (.cover-art__placeholder) instead of an SVG <linearGradient>, whose
// id would be duplicated in every row.
const PLACEHOLDER_BARS = (
    <svg viewBox="0 0 100 100" aria-hidden="true">
        {Array.from({ length: 9 }, (_, i) => (
            <rect
                key={i}
                x={22 + i * 7}
                y={25 + (i % 3) * 3}
                width="4"
                height={50 - (i % 3) * 6}
                fill="#38bdf8"
                opacity="0.65"
            />
        ))}
    </svg>
);

/**
 * Artwork lookups are cached for the session by track URI. Resolved values
 * are kept separately so a remounting row (e.g. scrolled back into the
 * virtualized queue) renders its image on the first frame, with no
 * placeholder flash and no IPC round-trip.
 */
const resolvedArtwork = new Map<string, string | null>();
const pendingArtwork = new Map<string, Promise<string | null>>();

/**
 * Bumped per URI when a track's artwork changes, so mounted components
 * re-read the cache instead of keeping the old image.
 */
const artworkVersions = new Map<string, number>();
const versionListeners = new Set<() => void>();

export function artworkVersion(trackUri: string): number {
    return artworkVersions.get(trackUri) ?? 0;
}

export function subscribeToArtworkVersions(listener: () => void): () => void {
    versionListeners.add(listener);
    return () => versionListeners.delete(listener);
}

/**
 * Drops a track's cached artwork after its cover changed. Pass the new image
 * URL when it's already known (`null` for none) to skip the next lookup.
 */
export function invalidateTrackArtwork(trackUri: string, src?: string | null): void {
    pendingArtwork.delete(trackUri);

    if (src === undefined) {
        resolvedArtwork.delete(trackUri);
    } else {
        resolvedArtwork.set(trackUri, src);
    }

    artworkVersions.set(trackUri, artworkVersion(trackUri) + 1);
    versionListeners.forEach(listener => listener());
}

/** Changes whenever `trackUri`'s artwork is invalidated. */
export function useArtworkVersion(trackUri?: string): number {
    return useSyncExternalStore(subscribeToArtworkVersions, () =>
        trackUri ? artworkVersion(trackUri) : 0
    );
}

function fetchArtwork(trackUri: string): Promise<string | null> {
    let pending = pendingArtwork.get(trackUri);

    if (!pending) {
        const version = artworkVersion(trackUri);

        pending = invoke<string | null>("get_track_artwork", { path: trackUri })
            .then(cachedPath => {
                const src = cachedPath ? convertFileSrc(cachedPath) : null;

                // A lookup started before the cover changed must not cache
                // the old image.
                if (artworkVersion(trackUri) !== version) {
                    return loadTrackArtwork(trackUri);
                }

                resolvedArtwork.set(trackUri, src);
                return src;
            })
            .finally(() => {
                if (pendingArtwork.get(trackUri) === pending) {
                    pendingArtwork.delete(trackUri);
                }
            });

        pendingArtwork.set(trackUri, pending);
    }

    return pending;
}

/** A track's artwork URL (null when it has none), using the session cache. */
export function loadTrackArtwork(trackUri: string): Promise<string | null> {
    const cached = resolvedArtwork.get(trackUri);
    return cached !== undefined ? Promise.resolve(cached) : fetchArtwork(trackUri);
}

// Rows that flash past during a fast scroll unmount before this elapses and
// never hit the backend.
const LOAD_DELAY_MS = 75;

interface CoverArtProps {
    trackUri?: string;
    /**
     * A remote image (e.g. an online search result) used instead of looking
     * up `trackUri`'s embedded artwork. `null` shows the placeholder.
     */
    src?: string | null;
    alt?: string;
    className?: string;
    width?: number;
    height?: number;
    /** Fills the container instead of using `width`/`height`. */
    fill?: boolean;
}

/** `undefined` = not looked up yet, `null` = the track has no artwork. */
function cachedSrc(trackUri?: string): string | null | undefined {
    return trackUri ? resolvedArtwork.get(trackUri) : null;
}

/**
 * Resolves a track's embedded artwork to an image URL, sharing the session
 * cache. `undefined` while loading, `null` when there is none (or it failed).
 * Pass `enabled = false` to skip the lookup entirely.
 */
export function useTrackArtwork(
    trackUri?: string,
    enabled = true
): string | null | undefined {
    const [imageSrc, setImageSrc] = useState(() =>
        enabled ? cachedSrc(trackUri) : undefined
    );
    const version = useArtworkVersion(enabled ? trackUri : undefined);

    useEffect(() => {
        if (!enabled) return;

        const cached = cachedSrc(trackUri);

        setImageSrc(cached);

        if (!trackUri || cached !== undefined) return;

        let cancelled = false;

        const timer = setTimeout(() => {
            fetchArtwork(trackUri)
                .then(src => {
                    if (!cancelled) setImageSrc(src);
                })
                .catch(error => {
                    if (!cancelled) {
                        console.error("Failed to load track artwork:", error);
                        setImageSrc(null);
                    }
                });
        }, LOAD_DELAY_MS);

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [trackUri, enabled, version]);

    return imageSrc;
}

export function CoverArt({
    trackUri,
    src,
    alt = "Cover art",
    className = "",
    width = 76,
    height = 76,
    fill = false,
}: CoverArtProps) {
    const artwork = useTrackArtwork(trackUri, src === undefined);
    const imageSrc = src !== undefined ? src : artwork;
    const [failed, setFailed] = useState(false);

    useEffect(() => setFailed(false), [imageSrc]);

    return (
        <div
            className={`cover-art ${className}`.trim()}
            style={fill ? { width: "100%", height: "100%" } : { width, height }}
        >
            {imageSrc && !failed ? (
                <img
                    className="cover-art__image"
                    src={imageSrc}
                    alt={alt}
                    width={fill ? undefined : width}
                    height={fill ? undefined : height}
                    loading="lazy"
                    onError={() => setFailed(true)}
                />
            ) : (
                <div className="cover-art__placeholder">
                    {PLACEHOLDER_BARS}
                </div>
            )}
        </div>
    );
}
