import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import type { LyricsResult, OnlineError, Track } from "@music/shared-types";
import { fetchLyrics } from "./lyrics-api";

export const lyricsQueryKey = (track: Pick<Track, "id" | "uri">) => ["lyrics", track.id, track.uri] as const;

/** The lyrics of `track` (null: nothing playing), and a way to search again. */
export function useLyrics(track: Track | null) {
    const client = useQueryClient();
    const [searching, setSearching] = useState(false);
    const [searchError, setSearchError] = useState<OnlineError | null>(null);

    const query = useQuery<LyricsResult, OnlineError>({
        queryKey: track ? lyricsQueryKey(track) : ["lyrics", null],
        queryFn: () => fetchLyrics(track!),
        enabled: track !== null,
        // A song's lyrics only change when its file does; Search again refetches.
        staleTime: Infinity,
        retry: false,
    });

    const searchAgain = useCallback(async () => {
        if (!track) return;

        setSearching(true);
        setSearchError(null);
        try {
            client.setQueryData(lyricsQueryKey(track), await fetchLyrics(track, true));
        } catch (error) {
            setSearchError(error as OnlineError);
        } finally {
            setSearching(false);
        }
    }, [client, track]);

    return {
        lyrics: query.data ?? null,
        loading: query.isPending && track !== null,
        error: query.error ?? searchError,
        retry: () => void query.refetch(),
        searching,
        searchAgain,
    };
}

/** What an error says, for the user. */
export function errorMessage(error: OnlineError): string {
    return "message" in error ? error.message : "Couldn't get the lyrics.";
}
