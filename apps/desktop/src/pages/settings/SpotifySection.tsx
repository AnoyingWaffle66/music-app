import { settingsSectionDomId } from "./settings-sections";
import { useEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { SpotifyPlaylist } from "@music/shared-types";
import { CoverArt } from "../../components/cover-art/CoverArt";
import { HeartFilledIcon } from "../../components/icons/icons";
import { pluralize } from "../../format";
import { importFromSpotify, useImportStore } from "../../spotify/import-store";
import {
    describeSpotifyError,
    SPOTIFY_DASHBOARD_URL,
    SPOTIFY_REDIRECT_URI,
    spotifyOnServer,
} from "../../spotify/spotify-api";
import {
    cancelSpotifyConnect,
    connectSpotify,
    disconnectSpotify,
    loadSpotifyLibrary,
    refreshSpotifyStatus,
    setClientId,
    useSpotifySession,
} from "../../spotify/spotify-session";
import { useLibraryStore } from "../../stores/library-store";
import { navigate, notify } from "../../stores/ui-store";

const CLIENT_ID_PATTERN = /^[A-Za-z0-9]{32}$/;

export function SpotifySection() {
    const phase = useSpotifySession(state => state.phase);
    const user = useSpotifySession(state => state.user);
    const error = useSpotifySession(state => state.error);

    useEffect(() => {
        void refreshSpotifyStatus();
    }, []);

    return (
        <section className="settings-card" id={settingsSectionDomId("spotify")}>
            <h2 className="settings-card__title">Import from Spotify</h2>
            <p className="settings-card__text">
                Copy your Spotify playlists and Liked Songs into this app. Songs you don't have yet
                are found and downloaded automatically. Anything that can't be matched waits for
                you on the Downloads page.
            </p>

            {spotifyOnServer() && (
                <p className="settings-card__text settings-card__text--muted">
                    The server runs imports, so they keep going with this app closed. You log in here (a
                    browser is needed) and the login is handed to the server, which then holds it for every
                    device.
                </p>
            )}

            <div className="settings-callout">
                <strong>Spotify Premium is required.</strong> Spotify only lets personal apps like
                this one use its API through a developer app whose owner has an active Premium
                subscription. You create that developer app yourself, for free, with your Premium
                account. If Premium lapses, Spotify blocks the connection until it's renewed.
            </div>

            {phase === "connected" && user ? (
                <>
                    <div className="settings-row">
                        <span className="settings-row__value">
                            Connected as <strong>{user.displayName ?? user.id}</strong>
                        </span>
                        <button className="button button--secondary" onClick={() => void disconnectSpotify()}>
                            Disconnect
                        </button>
                    </div>
                    {error && <p className="page__error">{error}</p>}
                    <ImportPicker />
                </>
            ) : (
                <>
                    <SetupSteps />
                    <ConnectForm />
                    {error && <p className="page__error">{error}</p>}
                </>
            )}
        </section>
    );
}

function SetupSteps() {
    // Open by default until a Client ID has been entered.
    const [open, setOpen] = useState(() => !useSpotifySession.getState().clientId);

    const copy = async (text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            notify("Copied");
        } catch {
            notify("Couldn't copy");
        }
    };

    return (
        <details className="settings-steps" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
            <summary>How to get your Client ID</summary>
            <ol>
                <li>
                    Open the{" "}
                    <button className="link-button" onClick={() => void openUrl(SPOTIFY_DASHBOARD_URL)}>
                        Spotify developer dashboard
                    </button>{" "}
                    and log in with your <strong>Premium</strong> Spotify account.
                </li>
                <li>
                    Click <strong>Create app</strong>. Any name and description will do, for
                    example “My music player”.
                </li>
                <li>
                    Under <strong>Redirect URIs</strong>, add exactly:
                    <span className="settings-copy">
                        <code>{SPOTIFY_REDIRECT_URI}</code>
                        <button className="button button--secondary" onClick={() => void copy(SPOTIFY_REDIRECT_URI)}>
                            Copy
                        </button>
                    </span>
                </li>
                <li>
                    Under <strong>Which API/SDKs are you planning to use?</strong>, tick{" "}
                    <strong>Web API</strong>, accept the terms and click <strong>Save</strong>.
                </li>
                <li>
                    Open your new app's <strong>Settings</strong> and copy the{" "}
                    <strong>Client ID</strong>. You don't need the Client Secret.
                </li>
                <li>
                    Importing from a different Spotify account than the one that owns the app? Add
                    that account's email under <strong>User Management</strong> in the app (up to 5
                    users).
                </li>
                <li>
                    Paste the Client ID below and click <strong>Connect</strong>. Your browser opens
                    so you can approve access.
                </li>
            </ol>
            <p className="settings-card__text settings-card__text--muted">
                Spotify only shares the songs of playlists you created or collaborate on. Playlists
                you just follow, including ones made by Spotify, can't be imported.
            </p>
        </details>
    );
}

function ConnectForm() {
    const phase = useSpotifySession(state => state.phase);
    const clientId = useSpotifySession(state => state.clientId);
    const valid = CLIENT_ID_PATTERN.test(clientId.trim());
    const connecting = phase === "connecting";

    return (
        <form
            className="settings-row"
            onSubmit={event => {
                event.preventDefault();
                if (valid && !connecting) void connectSpotify();
            }}
        >
            <input
                className="text-input settings-row__input"
                value={clientId}
                placeholder="Client ID (32 characters)"
                aria-label="Spotify Client ID"
                spellCheck={false}
                disabled={connecting}
                onChange={event => setClientId(event.target.value)}
            />
            {connecting ? (
                <>
                    <span className="settings-row__status">
                        <span className="spinner" aria-hidden="true" />
                        Approve access in your browser…
                    </span>
                    <button type="button" className="button button--secondary" onClick={cancelSpotifyConnect}>
                        Cancel
                    </button>
                </>
            ) : (
                <button type="submit" className="button button--primary" disabled={!valid}>
                    Connect
                </button>
            )}
        </form>
    );
}

const LIKED_KEY = "liked";

function ImportPicker() {
    const library = useSpotifySession(state => state.library);
    const loading = useSpotifySession(state => state.loadingLibrary);
    const fetching = useImportStore(state => state.fetching);
    const musicFolder = useLibraryStore(state => state.musicFolder);
    const hasLibrary = musicFolder !== null || spotifyOnServer();
    const [selected, setSelected] = useState<Set<string>>(() => new Set());
    const [importing, setImporting] = useState(false);

    // Importable first, keeping Spotify's order within each group.
    const playlists = useMemo(() => {
        const all = library?.playlists ?? [];
        return [...all.filter(p => p.importable), ...all.filter(p => !p.importable)];
    }, [library]);

    if (!library) {
        return (
            <div className="settings-row">
                {loading ? (
                    <span className="settings-row__status">
                        <span className="spinner" aria-hidden="true" />
                        Loading your playlists…
                    </span>
                ) : (
                    <button className="button button--secondary" onClick={() => void loadSpotifyLibrary()}>
                        Load playlists
                    </button>
                )}
            </div>
        );
    }

    const importable = playlists.filter(p => p.importable);
    const allKeys = [LIKED_KEY, ...importable.map(p => p.id)];
    const allSelected = allKeys.every(key => selected.has(key));
    const busy = importing || fetching !== null;

    const toggle = (key: string) =>
        setSelected(current => {
            const next = new Set(current);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });

    const runImport = async () => {
        setImporting(true);

        try {
            const summary = await importFromSpotify({
                liked: selected.has(LIKED_KEY),
                playlists: importable.filter(p => selected.has(p.id)),
            });

            setSelected(new Set());

            if (summary.queued > 0) {
                notify(`${pluralize(summary.inLibrary, "song")} already in your library, ${summary.queued} to download`);
                navigate({ name: "downloads" });
            } else {
                notify(`Imported ${pluralize(summary.inLibrary, "song")}`);
            }
        } catch (error) {
            notify(`Import failed: ${describeSpotifyError(error)}`);
        } finally {
            setImporting(false);
        }
    };

    return (
        <div className="spotify-import">
            <div className="spotify-import__toolbar">
                <label className="spotify-import__check">
                    <input
                        type="checkbox"
                        checked={allSelected}
                        onChange={() => setSelected(allSelected ? new Set() : new Set(allKeys))}
                    />
                    Select all
                </label>
                <button
                    className="button button--secondary"
                    onClick={() => void loadSpotifyLibrary()}
                    disabled={loading}
                >
                    Refresh
                </button>
            </div>

            <ul className="spotify-import__list">
                <li>
                    <label className="spotify-import__row">
                        <input type="checkbox" checked={selected.has(LIKED_KEY)} onChange={() => toggle(LIKED_KEY)} />
                        <span className="spotify-import__liked" aria-hidden="true">
                            <HeartFilledIcon />
                        </span>
                        <span className="spotify-import__text">
                            <span className="spotify-import__name">Liked Songs</span>
                            <span className="spotify-import__meta">{pluralize(library.likedCount, "song")}</span>
                        </span>
                    </label>
                </li>

                {playlists.map(playlist => (
                    <PlaylistRow
                        key={playlist.id}
                        playlist={playlist}
                        checked={selected.has(playlist.id)}
                        onToggle={() => toggle(playlist.id)}
                    />
                ))}
            </ul>

            {!hasLibrary && <p className="page__error">Choose a music folder above before importing.</p>}

            <div className="spotify-import__footer">
                {fetching && (
                    <span className="settings-row__status">
                        <span className="spinner" aria-hidden="true" />
                        {fetching}
                    </span>
                )}
                <button
                    className="button button--primary"
                    disabled={selected.size === 0 || busy || !hasLibrary}
                    onClick={() => void runImport()}
                >
                    {busy ? "Importing…" : selected.size > 0 ? `Import ${selected.size} selected` : "Import selected"}
                </button>
            </div>
        </div>
    );
}

interface PlaylistRowProps {
    playlist: SpotifyPlaylist;
    checked: boolean;
    onToggle: () => void;
}

function PlaylistRow({ playlist, checked, onToggle }: PlaylistRowProps) {
    const meta = playlist.importable
        ? [
              playlist.trackCount !== null ? pluralize(playlist.trackCount, "song") : null,
              playlist.ownerName ? `by ${playlist.ownerName}` : null,
          ]
              .filter(Boolean)
              .join(" · ")
        : "Followed playlist: Spotify doesn't share its songs";

    return (
        <li>
            <label
                className={["spotify-import__row", playlist.importable ? "" : "spotify-import__row--disabled"].join(" ")}
                title={playlist.importable ? undefined : "Spotify only shares the songs of playlists you own or collaborate on."}
            >
                <input type="checkbox" checked={checked} disabled={!playlist.importable} onChange={onToggle} />
                <CoverArt src={playlist.imageUrl} width={40} height={40} className="spotify-import__cover" alt="" />
                <span className="spotify-import__text">
                    <span className="spotify-import__name">{playlist.name}</span>
                    <span className="spotify-import__meta">{meta}</span>
                </span>
            </label>
        </li>
    );
}
