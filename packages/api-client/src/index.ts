/**
 * Client for the self-hosted music server's HTTP API (apps/server).
 *
 * Responses are validated, so pointing a device at something that isn't a
 * music server fails with a clear error instead of odd behaviour later.
 */
import type {
    DownloaderStatus,
    DownloadUpdate,
    LikedTrack,
    LyricsResult,
    OnlineError,
    OnlineSource,
    OnlineTrack,
    Playlist,
    ReportedQueue,
    SpotifyError,
    SpotifyLibrary,
    SpotifyPlaylist,
    SpotifyStatus,
    SpotifyUser,
    Track,
} from "@music/shared-types";
import { z } from "zod";

const DEFAULT_TIMEOUT_MS = 10_000;

// ---------- Response shapes (mirror apps/server/src/routes) ----------

export const serverHealthSchema = z.object({
    service: z.literal("music-server"),
    version: z.string(),
    serverId: z.string(),
    name: z.string(),
});
export type ServerHealth = z.infer<typeof serverHealthSchema>;

export const pairResultSchema = z.object({
    deviceId: z.string(),
    token: z.string(),
    serverId: z.string(),
    serverName: z.string(),
});
export type PairResult = z.infer<typeof pairResultSchema>;

export const deviceSchema = z.object({
    id: z.string(),
    name: z.string(),
    /** Unix ms. */
    createdAt: z.number(),
    lastSeenAt: z.number(),
    /** The device making the request. */
    current: z.boolean(),
});
export type ServerDevice = z.infer<typeof deviceSchema>;

export const pairingCodeSchema = z.object({
    code: z.string(),
    /** Unix ms. */
    expiresAt: z.number(),
});
export type PairingCode = z.infer<typeof pairingCodeSchema>;

export const serverInfoSchema = z.object({
    serverId: z.string(),
    name: z.string(),
    version: z.string(),
    startedAt: z.number(),
    uptimeSeconds: z.number(),
    libraryPath: z.string().nullable(),
    freeSpaceBytes: z.number().nullable(),
    trackCount: z.number().nullable(),
    defaultTrashPath: z.string(),
    /** From server.toml / environment; read-only. */
    boot: z.object({
        listen: z.string(),
        dataDir: z.string(),
        databasePath: z.string(),
        configPath: z.string().nullable(),
        behindProxy: z.boolean(),
    }),
    /** Whether the server can send smaller copies of songs (it has ffmpeg). Absent before server 0.12. */
    canConvertSongs: z.boolean().optional(),
});
export type ServerInfo = z.infer<typeof serverInfoSchema>;

/** How songs come from the server: as they are, or a smaller copy for slow links. */
export type SongQuality = "original" | "small";

/** Response header on a `quality=small` song: `m4a` when it's the converted copy. */
export const SONG_FORMAT_HEADER = "x-song-format";

/** Cover edge, in pixels, for list rows and other small covers. */
export const SMALL_COVER_SIZE = 256;

/** The little a device can change on the server; everything else is fixed. */
export const serverSettingsSchema = z.object({
    spotifyClientId: z.string().nullable(),
});
export type ServerSettings = z.infer<typeof serverSettingsSchema>;
export type ServerSettingsPatch = Partial<ServerSettings>;


/**
 * A song as the server lists it: `uri` is its path inside the server's
 * library and `sourceId` is "server". Checks what the apps rely on and
 * passes the rest of the tags through.
 */
const trackSchema = z
    .looseObject({
        id: z.string(),
        title: z.string(),
        uri: z.string(),
        sourceId: z.string(),
        duration: z.number().nullish(),
    })
    .transform(track => track as unknown as Track);

export const libraryStatusSchema = z.object({
    libraryPath: z.string().nullable(),
    scanning: z.boolean(),
    trackCount: z.number(),
    /** Unix ms of the last finished scan. */
    scannedAt: z.number().nullable(),
    error: z.string().nullable(),
    /**
     * Why the music folder can't be read right now (e.g. a network drive
     * that dropped out). Absent from servers before 0.12.2.
     */
    folderProblem: z.string().nullish(),
});
export type LibraryStatus = z.infer<typeof libraryStatusSchema>;

export const libraryListingSchema = z.object({
    status: libraryStatusSchema,
    tracks: z.array(trackSchema),
});
export type LibraryListing = z.infer<typeof libraryListingSchema>;

const playlistSchema = z
    .object({
        id: z.string(),
        ownerId: z.string(),
        name: z.string(),
        description: z.string().optional(),
        createdAt: z.string(),
        updatedAt: z.string(),
        entries: z.array(z.object({ entryId: z.string(), trackId: z.string(), addedAt: z.string() })),
    })
    .transform(playlist => playlist as Playlist);

const likedTrackSchema = z.object({ trackId: z.string(), likedAt: z.string() });
const likesSchema = z.array(likedTrackSchema).transform(likes => likes as LikedTrack[]);

export const collectionsSchema = z.object({
    playlists: z.array(playlistSchema),
    likes: likesSchema,
});
export type Collections = z.infer<typeof collectionsSchema>;

/** A song deleted from the server's library, as it was listed. */
const deletedSongSchema = z
    .looseObject({
        id: z.string(),
        title: z.string(),
        uri: z.string(),
        sourceId: z.string(),
        deletedAt: z.string(),
        /** Its file is still in the server's trash, so it can be restored. */
        inTrash: z.boolean(),
    })
    .transform(song => song as unknown as ServerDeletedSong);
export type ServerDeletedSong = Track & { deletedAt: string; inTrash: boolean };

const errorBodySchema = z.object({
    error: z.object({
        kind: z.string(),
        message: z.string(),
        field: z.string().optional(),
        /** For kind "online": the search/download error, as the apps' own. */
        online: z.object({ kind: z.string(), message: z.string().optional() }).optional(),
        /** For kind "spotify": the Spotify error, as the apps' own. */
        spotify: z.object({ kind: z.string(), message: z.string().optional() }).optional(),
    }),
});

// ---------- Now playing on other devices ----------

/** What a device is playing, as it reports it to the server (in server mode). */
export interface PlaybackReport {
    /** The song loaded, if any. */
    trackId: string | null;
    playing: boolean;
    /** Seconds into the song, as of `positionAt`. */
    position: number;
    /** Unix ms when `position` was read, to work out where it is now. */
    positionAt: number;
    duration: number;
    /** The queue: main queue in play order, where in it the song is, the queued songs and the shuffle. */
    queue: ReportedQueue;
}

export interface DevicePlayback {
    deviceId: string;
    deviceName: string;
    /** This device. */
    current: boolean;
    /** Connected for live updates, so it can be controlled remotely. */
    online: boolean;
    state: PlaybackReport | null;
    /** Unix ms of its last report. */
    updatedAt: number | null;
}

/** What one device can ask another to do. */
export type RemoteCommand =
    | { kind: "play" }
    | { kind: "pause" }
    | { kind: "toggle" }
    | { kind: "next" }
    | { kind: "previous" }
    | { kind: "seek"; position: number };

/** One listen, from the server's history. */
export interface Play {
    trackId: string;
    /** ISO 8601. */
    playedAt: string;
    deviceName: string | null;
}

const devicePlaybackSchema = z.array(
    z.object({
        deviceId: z.string(),
        deviceName: z.string(),
        current: z.boolean(),
        online: z.boolean(),
        state: z.looseObject({ trackId: z.string().nullable() }).nullable(),
        updatedAt: z.number().nullable(),
    })
).transform(devices => devices as unknown as DevicePlayback[]);

const historySchema = z.array(
    z.object({ trackId: z.string(), playedAt: z.string(), deviceName: z.string().nullable() })
);

/** Reading Spotify for an import can take minutes for big libraries. */
const SPOTIFY_TIMEOUT_MS = 10 * 60 * 1000;
/** Lyrics may wait on LRCLIB, retries included. */
const LYRICS_TIMEOUT_MS = 60_000;

/** A Spotify login handed from a device to the server. */
export interface SpotifyGrant {
    clientId: string;
    refreshToken: string;
    accessToken?: string | null;
    expiresIn?: number | null;
}

/** The server's Spotify import queue (items as the desktop's import store has them). */
const importStateSchema = z.object({
    items: z.array(z.looseObject({ spotify: z.looseObject({ spotifyId: z.string() }), status: z.string() })),
    fetching: z.string().nullable(),
});
export type ServerImportState = { items: unknown[]; fetching: string | null };

// ---------- Errors ----------

export type ApiErrorKind =
    /** Couldn't reach the server (offline, wrong address, timed out). */
    | "network"
    /** Something answered, but not a music server we understand. */
    | "badResponse"
    | "unauthorized"
    | "invalidPairingCode"
    | "rateLimited"
    | "notFound"
    | "invalid"
    /** Search, matching or downloading failed; see `ApiError.online`. */
    | "online"
    /** Talking to Spotify failed; see `ApiError.spotify`. */
    | "spotify"
    | "internal";

export class ApiError extends Error {
    readonly kind: ApiErrorKind;
    /** The request field a validation error is about. */
    readonly field: string | undefined;
    readonly status: number | undefined;
    /** For kind "online": the error as the apps' search/download code knows it. */
    readonly online: OnlineError | undefined;
    /** For kind "spotify": the error as the apps' Spotify code knows it. */
    readonly spotify: SpotifyError | undefined;

    constructor(
        kind: ApiErrorKind,
        message: string,
        field?: string,
        status?: number,
        online?: OnlineError,
        spotify?: SpotifyError
    ) {
        super(message);
        this.name = "ApiError";
        this.kind = kind;
        this.field = field;
        this.status = status;
        this.online = online;
        this.spotify = spotify;
    }
}

const KNOWN_KINDS = new Set<string>([
    "unauthorized",
    "invalidPairingCode",
    "rateLimited",
    "notFound",
    "invalid",
    "online",
    "spotify",
    "internal",
]);

// ---------- Addresses ----------

/**
 * Turns what someone typed ("192.168.1.10:4600", "music.example.com/")
 * into a base URL ("http://192.168.1.10:4600"), or null if it can't be one.
 */
export function normalizeServerUrl(input: string): string | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;

    try {
        const url = new URL(withScheme);
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        if (!url.hostname) return null;

        // Keep a path prefix (a server behind a reverse proxy at /music).
        const path = url.pathname.replace(/\/+$/, "");
        return `${url.protocol}//${url.host}${path}`;
    } catch {
        return null;
    }
}

/**
 * Whether `url` points at this machine or a private network, where plain
 * HTTP is fine. Anything else should use HTTPS.
 */
export function isLocalNetworkUrl(url: string): boolean {
    let host: string;

    try {
        host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    } catch {
        return false;
    }

    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".home.arpa")) {
        return true;
    }

    const v4 = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
    if (v4) {
        const [a, b] = [Number(v4[1]), Number(v4[2])];
        return (
            a === 10 ||
            a === 127 ||
            (a === 192 && b === 168) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 169 && b === 254) ||
            (a === 100 && b >= 64 && b <= 127) // Tailscale / CGNAT
        );
    }

    // IPv6 loopback, unique-local (fc00::/7) and link-local (fe80::/10).
    return host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
}

// ---------- Client ----------

export interface ApiClientOptions {
    /** As returned by {@link normalizeServerUrl}. */
    baseUrl: string;
    /** The device token from pairing; omit for public endpoints. */
    token?: string | null;
    timeoutMs?: number;
}

export class ApiClient {
    private readonly baseUrl: string;
    private readonly token: string | null;
    private readonly timeoutMs: number;

    constructor(options: ApiClientOptions) {
        this.baseUrl = options.baseUrl.replace(/\/+$/, "");
        this.token = options.token ?? null;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    }

    private async request<T>(
        method: string,
        path: string,
        schema: z.ZodType<T> | null,
        body?: unknown,
        timeoutMs: number = this.timeoutMs
    ): Promise<T> {
        const headers: Record<string, string> = {};
        if (this.token) headers.Authorization = `Bearer ${this.token}`;
        if (body !== undefined) headers["Content-Type"] = "application/json";

        let response: Response;
        // Not `AbortSignal.timeout`: React Native's runtime lacks it.
        const abort = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            abort.abort();
        }, timeoutMs);

        try {
            response = await fetch(`${this.baseUrl}${path}`, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: abort.signal,
            });
        } catch {
            throw new ApiError(
                "network",
                timedOut
                    ? "The server didn't answer in time."
                    : "Couldn't reach the server. Check the address and that the server is running."
            );
        } finally {
            clearTimeout(timer);
        }

        const text = await response.text();
        let json: unknown = null;

        if (text) {
            try {
                json = JSON.parse(text);
            } catch {
                throw new ApiError("badResponse", "That address answered, but it isn't a music server.", undefined, response.status);
            }
        }

        if (!response.ok) {
            const parsed = errorBodySchema.safeParse(json);

            if (parsed.success) {
                const { kind, message, field, online, spotify } = parsed.data.error;
                throw new ApiError(
                    KNOWN_KINDS.has(kind) ? (kind as ApiErrorKind) : "internal",
                    message,
                    field,
                    response.status,
                    online ? ({ message, ...online } as OnlineError) : undefined,
                    spotify ? ({ message, ...spotify } as SpotifyError) : undefined
                );
            }

            throw new ApiError(
                response.status === 404 ? "badResponse" : "internal",
                response.status === 404
                    ? "That address answered, but it isn't a music server."
                    : `The server failed (HTTP ${response.status}).`,
                undefined,
                response.status
            );
        }

        if (!schema) return undefined as T;

        const parsed = schema.safeParse(json);

        if (!parsed.success) {
            throw new ApiError(
                "badResponse",
                "The server sent something this app doesn't understand. Are both up to date?",
                undefined,
                response.status
            );
        }

        return parsed.data;
    }

    // ---------- Public ----------

    health(): Promise<ServerHealth> {
        return this.request("GET", "/api/health", serverHealthSchema);
    }

    /** Trades a pairing code for this device's token. */
    pair(code: string, deviceName: string): Promise<PairResult> {
        return this.request("POST", "/api/pair", pairResultSchema, { code, deviceName });
    }

    // ---------- Paired devices only ----------

    info(): Promise<ServerInfo> {
        return this.request("GET", "/api/info", serverInfoSchema);
    }

    devices(): Promise<ServerDevice[]> {
        return this.request("GET", "/api/devices", z.array(deviceSchema));
    }

    renameCurrentDevice(name: string): Promise<ServerDevice> {
        return this.request("PATCH", "/api/devices/current", deviceSchema, { name });
    }

    /** Revokes a device's access; removing the current device unpairs it. */
    removeDevice(id: string): Promise<void> {
        return this.request("DELETE", `/api/devices/${encodeURIComponent(id)}`, null);
    }

    /** Warns the other devices that this server is about to be removed. */
    retire(): Promise<void> {
        return this.request("POST", "/api/server/retire", null);
    }

    /** A one-time code for pairing another device. */
    createPairingCode(): Promise<PairingCode> {
        return this.request("POST", "/api/pairing-codes", pairingCodeSchema);
    }

    settings(): Promise<ServerSettings> {
        return this.request("GET", "/api/settings", serverSettingsSchema);
    }

    /** Changes the given settings; `null` clears a nullable one. */
    updateSettings(patch: ServerSettingsPatch): Promise<ServerSettings> {
        return this.request("PATCH", "/api/settings", serverSettingsSchema, patch);
    }

    /** Every song in the server's library, sorted by title. */
    library(): Promise<LibraryListing> {
        return this.request("GET", "/api/library", libraryListingSchema);
    }

    libraryStatus(): Promise<LibraryStatus> {
        return this.request("GET", "/api/library/status", libraryStatusSchema);
    }

    /** Starts a rescan of the server's library; poll the status for the end. */
    scanLibrary(): Promise<LibraryStatus> {
        return this.request("POST", "/api/library/scan", libraryStatusSchema);
    }

    // ---------- Playlists and likes ----------

    /** Playlists and likes in one request. */
    collections(): Promise<Collections> {
        return this.request("GET", "/api/collections", collectionsSchema);
    }

    playlists(): Promise<Playlist[]> {
        return this.request("GET", "/api/playlists", z.array(playlistSchema));
    }

    /** `id`: chosen by the device for a playlist made offline (created once). */
    createPlaylist(name: string, description?: string, id?: string): Promise<Playlist> {
        return this.request("POST", "/api/playlists", playlistSchema, { name, description, id });
    }

    renamePlaylist(id: string, name: string): Promise<Playlist> {
        return this.request("PATCH", `/api/playlists/${encodeURIComponent(id)}`, playlistSchema, { name });
    }

    deletePlaylist(id: string): Promise<void> {
        return this.request("DELETE", `/api/playlists/${encodeURIComponent(id)}`, null);
    }

    addTracks(id: string, trackIds: string[]): Promise<Playlist> {
        return this.request("POST", `/api/playlists/${encodeURIComponent(id)}/entries`, playlistSchema, { trackIds });
    }

    removeEntry(id: string, entryId: string): Promise<Playlist> {
        return this.request(
            "DELETE",
            `/api/playlists/${encodeURIComponent(id)}/entries/${encodeURIComponent(entryId)}`,
            playlistSchema
        );
    }

    moveEntry(id: string, entryId: string, toIndex: number): Promise<Playlist> {
        return this.request(
            "PUT",
            `/api/playlists/${encodeURIComponent(id)}/entries/${encodeURIComponent(entryId)}/position`,
            playlistSchema,
            { toIndex }
        );
    }

    /** Adds playlists keeping their ids; ones the server has are skipped. */
    importPlaylists(playlists: Playlist[]): Promise<{ imported: number; skipped: number }> {
        return this.request(
            "POST",
            "/api/playlists/import",
            z.object({ imported: z.number(), skipped: z.number() }),
            { playlists }
        );
    }

    likes(): Promise<LikedTrack[]> {
        return this.request("GET", "/api/likes", likesSchema);
    }

    setLiked(trackId: string, liked: boolean): Promise<LikedTrack[]> {
        return this.request(liked ? "PUT" : "DELETE", `/api/likes/${encodeURIComponent(trackId)}`, likesSchema);
    }

    /** Changes when a liked song was liked, which orders Liked Songs. */
    setLikedAt(trackId: string, likedAt: string): Promise<LikedTrack[]> {
        return this.request("PUT", `/api/likes/${encodeURIComponent(trackId)}/liked-at`, likesSchema, { likedAt });
    }

    /** Likes many songs keeping their dates; liked ones stay as they are. */
    importLikes(likes: LikedTrack[]): Promise<LikedTrack[]> {
        return this.request("POST", "/api/likes/import", likesSchema, { likes });
    }

    /** Points playlist entries and likes at new track ids (old → new). */
    async replaceTrackIds(changes: ReadonlyMap<string, string>): Promise<boolean> {
        const result = await this.request("POST", "/api/track-ids/replace", z.object({ changed: z.boolean() }), {
            changes: Object.fromEntries(changes),
        });
        return result.changed;
    }

    // ---------- Deleting songs ----------

    /** Moves a song to the server's trash; returns it as deleted. */
    deleteTrack(id: string): Promise<ServerDeletedSong> {
        return this.request("DELETE", `/api/tracks/${encodeURIComponent(id)}`, deletedSongSchema);
    }

    deletedSongs(): Promise<ServerDeletedSong[]> {
        return this.request("GET", "/api/deleted-songs", z.array(deletedSongSchema));
    }

    /** Takes a song off the deleted list and empties it from the trash. */
    forgetDeletedSong(id: string): Promise<void> {
        return this.request("DELETE", `/api/deleted-songs/${encodeURIComponent(id)}`, null);
    }

    /**
     * Lists songs deleted before the library moved to the server (from peer
     * sync), with no file in the trash. Songs already listed are left alone.
     */
    importDeletedSongs(songs: object[]): Promise<{ added: number }> {
        return this.request("POST", "/api/deleted-songs/import", z.object({ added: z.number() }), { songs });
    }

    /** Puts a deleted song back from the trash; returns it as listed. */
    restoreDeletedSong(id: string): Promise<Track> {
        return this.request("POST", `/api/deleted-songs/${encodeURIComponent(id)}/restore`, trackSchema);
    }

    // ---------- Online search and downloads ----------

    /**
     * Ranked results from `source`, or (null) Deezer falling back to
     * MusicBrainz; a newer search from this device supersedes it.
     */
    onlineSearch(query: string, source: OnlineSource | null = null): Promise<OnlineTrack[]> {
        const sourceParam = source ? `&source=${source}` : "";
        return this.request(
            "GET",
            `/api/online/search?q=${encodeURIComponent(query)}${sourceParam}`,
            z.array(z.looseObject({ recordingId: z.string() })).transform(t => t as unknown as OnlineTrack[])
        );
    }

    onlineMatch(title: string, artist: string, isrc: string | null, lengthMs: number | null): Promise<OnlineTrack | null> {
        return this.request(
            "POST",
            "/api/online/match",
            z.looseObject({ recordingId: z.string() }).nullable().transform(t => t as unknown as OnlineTrack | null),
            { title, artist, isrc, lengthMs }
        );
    }

    /** Song `id`'s lyrics; `refresh` searches again for one that had none. */
    trackLyrics(id: string, refresh = false): Promise<LyricsResult> {
        return this.request(
            refresh ? "POST" : "GET",
            `/api/tracks/${encodeURIComponent(id)}/lyrics${refresh ? "/refresh" : ""}`,
            z.object({ status: z.enum(["found", "none", "instrumental"]), lrc: z.string().optional() }),
            undefined,
            LYRICS_TIMEOUT_MS
        );
    }

    async onlinePreviewUrl(recordingId: string): Promise<string | null> {
        const result = await this.request(
            "GET",
            `/api/online/preview?recordingId=${encodeURIComponent(recordingId)}`,
            z.object({ url: z.string().nullable() })
        );
        return result.url;
    }

    tools(): Promise<DownloaderStatus> {
        return this.request("GET", "/api/online/tools", z.looseObject({}).transform(s => s as unknown as DownloaderStatus));
    }

    /** Installs or updates yt-dlp on the server now. */
    updateTools(): Promise<DownloaderStatus> {
        return this.request(
            "POST",
            "/api/online/tools/update",
            z.looseObject({}).transform(s => s as unknown as DownloaderStatus)
        );
    }

    /** Downloads into the server's library; progress comes as `download` events. */
    async startDownload(track: OnlineTrack, sourceUrl: string | null): Promise<string> {
        const result = await this.request("POST", "/api/downloads", z.object({ jobId: z.string() }), {
            track,
            sourceUrl,
        });
        return result.jobId;
    }

    /**
     * The latest update of each recent download job, oldest first, shaped
     * like `download` events: to catch up on ones missed while away.
     */
    downloads(): Promise<(DownloadUpdate & { onlineTrack?: OnlineTrack })[]> {
        return this.request(
            "GET",
            "/api/downloads",
            z.array(z.looseObject({}).transform(job => job as unknown as DownloadUpdate & { onlineTrack?: OnlineTrack }))
        );
    }

    /** Whether the server's downloads (and Spotify import matching) are paused. */
    async downloadsPaused(): Promise<boolean> {
        return (await this.request("GET", "/api/downloads/paused", z.object({ paused: z.boolean() }))).paused;
    }

    /** Pauses or resumes the server's downloads; every device gets a `downloadsPaused` event. */
    async setDownloadsPaused(paused: boolean): Promise<void> {
        await this.request("PUT", "/api/downloads/paused", z.object({ paused: z.boolean() }), { paused });
    }

    async cancelDownload(jobId: string): Promise<boolean> {
        try {
            await this.request("DELETE", `/api/downloads/${encodeURIComponent(jobId)}`, null);
            return true;
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) return false;
            throw error;
        }
    }

    /** Replaces a song's audio from a YouTube link (`redownload` events, then `redownloadDone`). */
    redownload(trackId: string, url: string): Promise<void> {
        return this.request("POST", `/api/tracks/${encodeURIComponent(trackId)}/redownload`, null, { url });
    }

    async cancelRedownload(trackId: string): Promise<boolean> {
        try {
            await this.request("DELETE", `/api/tracks/${encodeURIComponent(trackId)}/redownload`, null);
            return true;
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) return false;
            throw error;
        }
    }

    // ---------- Spotify (the server's connection and imports) ----------

    spotifyStatus(): Promise<SpotifyStatus> {
        return this.request("GET", "/api/spotify", z.looseObject({ connected: z.boolean() }).transform(s => s as unknown as SpotifyStatus));
    }

    /** Hands a Spotify login made on this device to the server. */
    connectSpotify(grant: SpotifyGrant): Promise<SpotifyUser> {
        return this.request("POST", "/api/spotify/session", z.looseObject({ id: z.string() }).transform(u => u as unknown as SpotifyUser), grant);
    }

    disconnectSpotify(): Promise<void> {
        return this.request("DELETE", "/api/spotify/session", null);
    }

    spotifyLibrary(): Promise<SpotifyLibrary> {
        return this.request(
            "GET",
            "/api/spotify/library",
            z.looseObject({ likedCount: z.number() }).transform(l => l as unknown as SpotifyLibrary),
            undefined,
            SPOTIFY_TIMEOUT_MS
        );
    }

    importState(): Promise<ServerImportState> {
        return this.request("GET", "/api/spotify/import", importStateSchema);
    }

    /** Reads the selection from Spotify on the server and queues what's missing. */
    startImport(selection: { liked: boolean; playlists: SpotifyPlaylist[] }): Promise<{ inLibrary: number; queued: number }> {
        return this.request(
            "POST",
            "/api/spotify/import",
            z.object({ inLibrary: z.number(), queued: z.number() }),
            selection,
            SPOTIFY_TIMEOUT_MS
        );
    }

    retryImportItem(spotifyId: string): Promise<void> {
        return this.request("POST", `/api/spotify/import/items/${encodeURIComponent(spotifyId)}/retry`, null);
    }

    chooseImportMatch(spotifyId: string, online: OnlineTrack): Promise<void> {
        return this.request("POST", `/api/spotify/import/items/${encodeURIComponent(spotifyId)}/choice`, null, online);
    }

    skipImportItem(spotifyId: string): Promise<void> {
        return this.request("DELETE", `/api/spotify/import/items/${encodeURIComponent(spotifyId)}`, null);
    }

    clearFinishedImports(): Promise<void> {
        return this.request("POST", "/api/spotify/import/clear-finished", null);
    }

    cancelAllImports(): Promise<void> {
        return this.request("POST", "/api/spotify/import/cancel-all", null);
    }

    // ---------- Now playing, remote control, history ----------

    /** Tells the server (and so the other devices) what this device plays. */
    reportPlayback(report: PlaybackReport): Promise<void> {
        return this.request("PUT", "/api/playback", null, report);
    }

    /** Every paired device with what it last reported playing. */
    devicePlayback(): Promise<DevicePlayback[]> {
        return this.request("GET", "/api/playback", devicePlaybackSchema);
    }

    /** Asks another (online) device to play, pause, skip or seek. */
    sendCommand(deviceId: string, command: RemoteCommand): Promise<void> {
        return this.request("POST", `/api/devices/${encodeURIComponent(deviceId)}/commands`, null, command);
    }

    recordPlay(trackId: string): Promise<void> {
        return this.request("POST", "/api/history", null, { trackId });
    }

    /** Recent listens, newest first. */
    history(limit = 100): Promise<Play[]> {
        return this.request("GET", `/api/history?limit=${limit}`, historySchema);
    }

    /** The WebSocket address for live events (see apps/server/src/events.rs). */
    /**
     * The song's audio file (send {@link authHeaders} with it). With
     * `"small"`, a 128 kbps AAC copy when the song is bigger and the server
     * can make one: the response then carries {@link SONG_FORMAT_HEADER}.
     */
    trackFileUrl(trackId: string, quality: SongQuality = "original"): string {
        const url = `${this.baseUrl}/api/tracks/${encodeURIComponent(trackId)}/file`;
        return quality === "small" ? `${url}?quality=small` : url;
    }

    /**
     * The song's cover image (send {@link authHeaders} with it). With
     * `size`, a JPEG at most that many pixels across (the server rounds up
     * to 128, 256 or 512) instead of the full cover.
     */
    artworkUrl(trackId: string, size?: number): string {
        const url = `${this.baseUrl}/api/tracks/${encodeURIComponent(trackId)}/artwork`;
        return size ? `${url}?size=${Math.ceil(size)}` : url;
    }

    /**
     * Where to PUT a song's raw bytes to add it to the library at `path`
     * (relative, with an audio extension; send {@link authHeaders}).
     * 201: added; 200: the server already had the same audio.
     */
    libraryUploadUrl(path: string): string {
        return `${this.baseUrl}/api/library/files?path=${encodeURIComponent(path)}`;
    }

    /** Headers that sign a request as this device. */
    authHeaders(): Record<string, string> {
        return this.token ? { Authorization: `Bearer ${this.token}` } : {};
    }

    eventsUrl(): string {
        return `${this.baseUrl.replace(/^http/, "ws")}/api/events`;
    }

    /** The device token, for authenticating the events connection. */
    get deviceToken(): string | null {
        return this.token;
    }

}
