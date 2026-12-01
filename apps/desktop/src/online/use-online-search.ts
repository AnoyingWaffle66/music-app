import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { OnlineTrack } from "@music/shared-types";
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

export function useOnlineSearch(query: string): OnlineSearch {
    const trimmed = query.trim();
    const debounced = useDebouncedValue(trimmed, DEBOUNCE_MS);
    const active = debounced.length >= MIN_QUERY_LENGTH;

    const result = useQuery({
        // Case and spacing don't change results.
        queryKey: ["online-search", debounced.toLowerCase().replace(/\s+/g, " ")],
        queryFn: () => onlineSearch(debounced),
        enabled: active,
        staleTime: 10 * 60_000,
        gcTime: 30 * 60_000,
        // Keep showing the last results while the next search loads.
        placeholderData: keepPreviousData,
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
