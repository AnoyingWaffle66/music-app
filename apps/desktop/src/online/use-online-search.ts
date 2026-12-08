import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { OnlineSource, OnlineTrack } from "@music/shared-types";
import { isOnlineError, onlineSearch } from "./online-api";

/** Wait this long after the last keystroke before searching. The
 *  MusicBrainz fallback allows ~1 request/s, so searching on every keystroke
 *  would queue up there. */
const DEBOUNCE_MS = 350;
const MIN_QUERY_LENGTH = 2;

function useDebouncedValue<T>(value: T, delayMs: number): T {
    const [debounced, setDebounced] = useState(value);

    useEffect(() => {
        const timer = setTimeout(() => setDebounced(value), delayMs);
        return () => clearTimeout(timer);
    }, [value, delayMs]);

    return debounced;
}

export interface OnlineSearch {
    /** False when the query is too short to search. */
    active: boolean;
    results: OnlineTrack[];
    /** Waiting for typing to stop or for the search to answer. */
    pending: boolean;
    /** Set when the latest search failed; previous results stay visible. */
    error: unknown;
    retry: () => void;
}

/** `source` null: Deezer, falling back to MusicBrainz. */
export function useOnlineSearch(query: string, source: OnlineSource | null = null): OnlineSearch {
    const trimmed = query.trim();
    const debounced = useDebouncedValue(trimmed, DEBOUNCE_MS);
    const active = debounced.length >= MIN_QUERY_LENGTH;

    const sourceKey = source ?? "auto";

    const result = useQuery({
        // Case and spacing don't change results.
        queryKey: ["online-search", sourceKey, debounced.toLowerCase().replace(/\s+/g, " ")],
        queryFn: () => onlineSearch(debounced, source),
        enabled: active,
        staleTime: 10 * 60_000,
        gcTime: 30 * 60_000,
        // Keep showing the last results while the next search loads, unless
        // the source changed: those results aren't the new source's.
        placeholderData: (previous, previousQuery) =>
            previousQuery?.queryKey[1] === sourceKey ? previous : undefined,
    });

    // "Superseded" means a newer search replaced this one: not an error.
    const superseded = isOnlineError(result.error) && result.error.kind === "superseded";

    return {
        active: trimmed.length >= MIN_QUERY_LENGTH,
        results: active ? result.data ?? [] : [],
        pending: trimmed !== debounced || result.isFetching || superseded,
        error: superseded ? null : result.error,
        retry: () => void result.refetch(),
    };
}
