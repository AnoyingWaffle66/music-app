import { invoke } from "@tauri-apps/api/core";
import { ApiError } from "@music/api-client";
import type { LyricsResult, OnlineError, Track } from "@music/shared-types";
import { isServerTrack } from "../stores/library-store";
import { onServer } from "../online/on-server";

/**
 * The lyrics of `track` from its `.lrc` file, fetched from LRCLIB (and saved
 * beside the song) when it has none. Server songs ask the server, whose
 * library holds their files; songs on this computer ask the app. Songs that
 * are neither (streamed from another device) have none here.
 *
 * `refresh` searches again for a song that had none. Rejects with an
 * `OnlineError`.
 */
export function fetchLyrics(track: Track, refresh = false): Promise<LyricsResult> {
    if (isServerTrack(track)) {
        return onServer(async client => {
            try {
                return await client.trackLyrics(track.id, refresh);
            } catch (error) {
                // A server from before lyrics doesn't know the route.
                if (error instanceof ApiError && error.kind === "badResponse" && error.status === 404) {
                    const outdated: OnlineError = {
                        kind: "other",
                        message: "Update the server to see lyrics for its songs.",
                    };
                    throw outdated;
                }
                throw error;
            }
        });
    }

    if (!isLocalPath(track.uri)) return Promise.resolve({ status: "none" });

    return invoke<LyricsResult>("track_lyrics", { track, refresh });
}

/** A file path on this computer, as opposed to a `scheme:` uri. */
function isLocalPath(uri: string): boolean {
    return uri.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(uri) || uri.startsWith("\\\\");
}
