import { useEffect, useState } from "react";
import { ApiError } from "@music/api-client";
import type { OnlineSource, OnlineTrack } from "@music/shared-types";
import { CoreError } from "../../modules/music-core";
import { describeServerError } from "../server/session";
import { onlineSearch } from "./local-online";

/**
 * Searching for songs online (Deezer, falling back to MusicBrainz): through
 * the server while it's connected, else on the phone. Waits for typing to
 * stop: the fallback allows about one request a second.
 */

const DEBOUNCE_MS = 400;
export const MIN_QUERY_LENGTH = 2;
const CACHE_LIMIT = 30;

/** Recent results by source and normalized query, so going back over a query is instant. */
const cache = new Map<string, OnlineTrack[]>();

function keyOf(query: string): string {
    return query.trim().toLowerCase().replace(/\s+/g, " ");
}

function remember(key: string, results: OnlineTrack[]): void {
    cache.delete(key);
    cache.set(key, results);
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

/** A newer search replaced this one: not an error. */
function isSuperseded(error: unknown): boolean {
    if (error instanceof CoreError) return error.kind === "superseded";
    return error instanceof ApiError && error.kind === "online" && error.online?.kind === "superseded";
}

export function describeOnlineError(error: unknown): string {
    if (error instanceof CoreError) return error.kind === "cancelled" ? "Cancelled." : error.message;
    if (error instanceof ApiError && error.online) {
        if (error.online.kind === "cancelled") return "Cancelled.";
        if (error.online.kind !== "superseded") return error.online.message;
    }
    return describeServerError(error);
}

export interface OnlineSearch {
    /** The query is long enough to search. */
    active: boolean;
    results: OnlineTrack[];
    /** Waiting for typing to stop or for the server to answer. */
    pending: boolean;
    error: string | null;
    retry: () => void;
}

/** `source` null: Deezer, falling back to MusicBrainz. */
export function useOnlineSearch(query: string, enabled: boolean, source: OnlineSource | null = null): OnlineSearch {
    const key = `${source ?? "auto"}:${keyOf(query)}`;
    const text = keyOf(query);
    const active = enabled && text.length >= MIN_QUERY_LENGTH;
    const [state, setState] = useState<{ key: string; results: OnlineTrack[]; error: string | null; loading: boolean }>({
        key: "",
        results: [],
        error: null,
        loading: false,
    });
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        if (!active) return;
        const cached = cache.get(key);
        if (cached) {
            setState({ key, results: cached, error: null, loading: false });
            return;
        }

        let stale = false;
        // Earlier results stay until the new ones come, unless they're from
        // another source.
        const sourcePrefix = `${source ?? "auto"}:`;
        setState(previous =>
            previous.key.startsWith(sourcePrefix)
                ? { ...previous, loading: true }
                : { ...previous, results: [], error: null, loading: true },
        );
        const timer = setTimeout(async () => {
            try {
                const results = await onlineSearch(text, source);
                remember(key, results);
                if (!stale) setState({ key, results, error: null, loading: false });
            } catch (error) {
                if (stale || isSuperseded(error)) return;
                setState(previous => ({ ...previous, key, error: describeOnlineError(error), loading: false }));
            }
        }, DEBOUNCE_MS);

        return () => {
            stale = true;
            clearTimeout(timer);
        };
    }, [key, text, source, active, attempt]);

    return {
        active,
        results: active ? state.results : [],
        pending: active && (state.loading || state.key !== key),
        error: active && state.key === key ? state.error : null,
        retry: () => setAttempt(n => n + 1),
    };
}
