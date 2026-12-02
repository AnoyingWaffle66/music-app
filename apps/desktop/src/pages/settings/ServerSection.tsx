import { useEffect, useState } from "react";
import {
    ApiError,
    isLocalNetworkUrl,
    normalizeServerUrl,
    type DirListing,
    type ServerDevice,
} from "@music/api-client";
import { FolderIcon } from "../../components/icons/icons";
import { pluralize } from "../../format";
import {
    cancelUpload,
    clearCache,
    loadTools,
    updateTools,
    copyCollectionsToServer,
    resetCopyCollections,
    findSongsToUpload,
    listServerFolders,
    loadCacheUsage,
    rescanServerLibrary,
    resetUpload,
    setCacheLimit,
    setLibraryMode,
    startUpload,
    updateServerSettings,
    checkServerAddress,
    clearPairingCode,
    createPairingCode,
    defaultDeviceName,
    describeServerError,
    pairWithServer,
    refreshServer,
    renameThisDevice,
    revokeDevice,
    unpairServer,
    useServerSession,
    type ServerCheck,
} from "../../server/server-session";
import { useLibraryStore } from "../../stores/library-store";
import {
    loadSettings,
    mergeSettings,
    PREFETCH_COUNT_MAX,
    SERVER_CACHE_SIZES_GB,
    type LibraryMode,
} from "../../settings";
import { confirmDialog, notify } from "../../stores/ui-store";
import { Segmented } from "./Segmented";
import { settingsSectionDomId } from "./settings-sections";

const PAIRING_CODE_PATTERN = /^[A-Za-z0-9]{8}$/;

export function ServerSection() {
    const connection = useServerSession(state => state.connection);

    return (
        <section className="settings-card" id={settingsSectionDomId("server")}>
            <h2 className="settings-card__title">Server</h2>
            <p className="settings-card__text">
                Pair with your own music server so every device shares one library: the same songs,
                playlists and downloads. The server is optional. Without one, this app keeps working
                from the music folder above.
            </p>

            {connection ? <PairedServer /> : <PairForm />}
        </section>
    );
}

/* ---------- Not paired ---------- */

function HttpWarning({ address }: { address: string }) {
    const url = normalizeServerUrl(address);

    if (!url || !url.startsWith("http://") || isLocalNetworkUrl(url)) return null;

    return (
        <div className="settings-callout">
            <strong>This address isn't on your local network and doesn't use HTTPS.</strong> Your
            device's access and your music would travel unencrypted over the internet. Put the
            server behind a reverse proxy with HTTPS and use its <code>https://</code> address.
        </div>
    );
}

function SetupSteps() {
    return (
        <details className="settings-steps">
            <summary>How to set up the server</summary>
            <ol>
                <li>
                    On the computer that will keep your music, build and start the server from this
                    project: <code>cargo run --release -p music-server</code>. It's one program with
                    nothing else to install.
                </li>
                <li>
                    It prints the address it listens on (port <strong>4600</strong> by default) and a{" "}
                    <strong>pairing code</strong>. Codes work once and expire after 10 minutes. Run{" "}
                    <code>music-server pairing-code</code> for a new one.
                </li>
                <li>
                    Enter that computer's address below, e.g. <code>192.168.1.10:4600</code>. If this
                    device can't reach it, allow port 4600 through that computer's firewall.
                </li>
                <li>
                    To change the port or where the server keeps its data, copy{" "}
                    <code>server.example.toml</code> to <code>server.toml</code> next to the server
                    and edit it.
                </li>
            </ol>
        </details>
    );
}

function PairForm() {
    const [address, setAddress] = useState("");
    const [code, setCode] = useState("");
    const [deviceName, setDeviceName] = useState("");
    const [check, setCheck] = useState<
        { state: "idle" } | { state: "checking" } | { state: "ok"; result: ServerCheck } | { state: "error"; message: string }
    >({ state: "idle" });
    const [pairing, setPairing] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;

        defaultDeviceName()
            .then(name => {
                if (!cancelled) setDeviceName(current => current || name);
            })
            .catch(() => {});

        return () => {
            cancelled = true;
        };
    }, []);

    const url = normalizeServerUrl(address);
    const normalizedCode = code.replace(/[\s-]/g, "");
    const canPair = url !== null && PAIRING_CODE_PATTERN.test(normalizedCode) && deviceName.trim() !== "" && !pairing;

    const testConnection = async () => {
        setCheck({ state: "checking" });

        try {
            setCheck({ state: "ok", result: await checkServerAddress(address) });
        } catch (error) {
            setCheck({ state: "error", message: describeServerError(error) });
        }
    };

    const pair = async () => {
        setPairing(true);
        setError(null);

        try {
            await pairWithServer(address, code, deviceName);
            notify("Paired with the server");
        } catch (error) {
            setError(describeServerError(error));
            if (error instanceof ApiError && error.kind === "invalidPairingCode") setCode("");
        } finally {
            setPairing(false);
        }
    };

    return (
        <>
            <SetupSteps />

            <div className="server-form">
                <label className="server-form__label" htmlFor="server-address">
                    Server address
                </label>
                <div className="settings-row">
                    <input
                        id="server-address"
                        className="text-input settings-row__input"
                        value={address}
                        placeholder="192.168.1.10:4600"
                        spellCheck={false}
                        autoComplete="off"
                        onChange={event => {
                            setAddress(event.target.value);
                            setCheck({ state: "idle" });
                        }}
                    />
                    <button
                        className="button button--secondary"
                        disabled={!url || check.state === "checking"}
                        onClick={() => void testConnection()}
                    >
                        Test connection
                    </button>
                </div>
                <ConnectionCheck check={check} />
                <HttpWarning address={address} />

                <label className="server-form__label" htmlFor="server-device-name">
                    This device's name
                </label>
                <input
                    id="server-device-name"
                    className="text-input server-form__input"
                    value={deviceName}
                    maxLength={64}
                    placeholder="e.g. Desktop"
                    onChange={event => setDeviceName(event.target.value)}
                />

                <label className="server-form__label" htmlFor="server-code">
                    Pairing code
                </label>
                <form
                    className="settings-row"
                    onSubmit={event => {
                        event.preventDefault();
                        if (canPair) void pair();
                    }}
                >
                    <input
                        id="server-code"
                        className="text-input settings-row__input server-form__code"
                        value={code}
                        placeholder="XXXX-XXXX"
                        maxLength={12}
                        spellCheck={false}
                        autoComplete="off"
                        onChange={event => setCode(event.target.value.toUpperCase())}
                    />
                    <button type="submit" className="button button--primary" disabled={!canPair}>
                        {pairing ? "Pairing…" : "Pair this device"}
                    </button>
                </form>
            </div>

            {error && <p className="page__error">{error}</p>}
        </>
    );
}

function ConnectionCheck({
    check,
}: {
    check: { state: "idle" } | { state: "checking" } | { state: "ok"; result: ServerCheck } | { state: "error"; message: string };
}) {
    switch (check.state) {
        case "idle":
            return null;
        case "checking":
            return (
                <span className="settings-row__status">
                    <span className="spinner" aria-hidden="true" />
                    Checking…
                </span>
            );
        case "ok":
            return (
                <span className="settings-row__status">
                    <StatusDot online />
                    Found <strong>{check.result.health.name}</strong> · version {check.result.health.version} ·{" "}
                    {check.result.latencyMs} ms
                </span>
            );
        case "error":
            return (
                <span className="settings-row__status">
                    <StatusDot online={false} />
                    {check.message}
                </span>
            );
    }
}

/* ---------- Paired ---------- */

function StatusDot({ online }: { online: boolean }) {
    return <span className={`server-dot ${online ? "server-dot--online" : "server-dot--offline"}`} aria-hidden="true" />;
}

function PairedServer() {
    const connection = useServerSession(state => state.connection)!;
    const status = useServerSession(state => state.status);
    const error = useServerSession(state => state.error);

    useEffect(() => {
        void refreshServer();
    }, []);

    const unpair = async () => {
        const confirmed = await confirmDialog({
            title: "Unpair this device?",
            message: `This device will stop using “${connection.serverName}”. You can pair it again with a new code.`,
            confirmLabel: "Unpair",
            destructive: true,
        });

        if (confirmed) {
            await unpairServer();
            notify("Unpaired from the server");
        }
    };

    if (status.kind === "revoked") {
        return (
            <>
                <div className="settings-callout">
                    <strong>This device was removed from “{connection.serverName}”.</strong> Pair it
                    again with a new code to keep using the server.
                </div>
                <div className="settings-row">
                    <button className="button button--primary" onClick={() => void unpairServer()}>
                        Pair again
                    </button>
                </div>
            </>
        );
    }

    return (
        <>
            <div className="settings-row">
                <span className="settings-row__value server-status">
                    {status.kind === "checking" || status.kind === "unknown" ? (
                        <>
                            <span className="spinner" aria-hidden="true" />
                            Connecting to <strong>{connection.serverName}</strong>…
                        </>
                    ) : status.kind === "online" ? (
                        <>
                            <StatusDot online />
                            Connected to <strong>{connection.serverName}</strong>
                            <span className="server-status__meta">
                                {connection.url} · {status.latencyMs} ms
                            </span>
                        </>
                    ) : (
                        <>
                            <StatusDot online={false} />
                            Can't reach <strong>{connection.serverName}</strong>
                            <span className="server-status__meta">{status.message}</span>
                        </>
                    )}
                </span>
                <button
                    className="button button--secondary"
                    disabled={status.kind === "checking"}
                    onClick={() => void refreshServer()}
                >
                    Refresh
                </button>
                <button className="button button--secondary" onClick={() => void unpair()}>
                    Unpair
                </button>
            </div>

            {error && <p className="page__error">{error}</p>}

            <LibraryModeChoice />

            {status.kind === "online" && (
                <>
                    <ServerLibrary />
                    <ServerDownloads />
                    <ServerTrash />
                    <UploadSongs />
                </>
            )}

            <OfflineCache />

            {status.kind === "online" && (
                <>
                    <DeviceList />
                    <ServerDetails />
                </>
            )}
        </>
    );
}

function formatAgo(ms: number): string {
    const seconds = Math.max(0, (Date.now() - ms) / 1000);

    if (seconds < 90) return "just now";
    if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
    if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`;
    return `${Math.round(seconds / 86_400)} days ago`;
}

function DeviceRow({ device }: { device: ServerDevice }) {
    const [name, setName] = useState(device.name);
    const changed = name.trim() !== "" && name.trim() !== device.name;

    useEffect(() => setName(device.name), [device.name]);

    const revoke = async () => {
        const confirmed = await confirmDialog({
            title: `Remove “${device.name}”?`,
            message: "It loses access to the server at once. It can pair again later with a new code.",
            confirmLabel: "Remove",
            destructive: true,
        });

        if (confirmed) await revokeDevice(device.id);
    };

    return (
        <li className="server-devices__row">
            {device.current ? (
                <form
                    className="server-devices__rename"
                    onSubmit={event => {
                        event.preventDefault();
                        if (changed) void renameThisDevice(name).then(ok => ok && notify("Device renamed"));
                    }}
                >
                    <input
                        className="text-input server-devices__name-input"
                        value={name}
                        maxLength={64}
                        aria-label="This device's name"
                        onChange={event => setName(event.target.value)}
                    />
                    {changed && (
                        <button type="submit" className="button button--secondary">
                            Save
                        </button>
                    )}
                    <span className="server-devices__tag">This device</span>
                </form>
            ) : (
                <>
                    <span className="server-devices__name">{device.name}</span>
                    <span className="server-devices__meta">Last seen {formatAgo(device.lastSeenAt)}</span>
                    <button className="button button--secondary" onClick={() => void revoke()}>
                        Remove
                    </button>
                </>
            )}
        </li>
    );
}

function PairingCodeBox() {
    const pairingCode = useServerSession(state => state.pairingCode);
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        if (!pairingCode) return;

        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [pairingCode]);

    if (!pairingCode) {
        return (
            <div className="settings-row">
                <button className="button button--secondary" onClick={() => void createPairingCode()}>
                    Pair another device
                </button>
            </div>
        );
    }

    const left = Math.max(0, Math.round((pairingCode.expiresAt - now) / 1000));

    return (
        <div className="server-code">
            {left > 0 ? (
                <>
                    <code className="server-code__value">{pairingCode.code}</code>
                    <span className="server-code__meta">
                        Enter this on the other device. Works once, for {Math.floor(left / 60)}:
                        {String(left % 60).padStart(2, "0")} more.
                    </span>
                </>
            ) : (
                <span className="server-code__meta">That code expired.</span>
            )}
            <button className="button button--secondary" onClick={clearPairingCode}>
                Done
            </button>
        </div>
    );
}

function DeviceList() {
    const devices = useServerSession(state => state.devices);

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Paired devices</h3>
            <ul className="server-devices">
                {devices?.map(device => <DeviceRow key={device.id} device={device} />)}
            </ul>
            <PairingCodeBox />
        </div>
    );
}

function formatBytes(bytes: number): string {
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let unit = 0;

    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }

    return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatUptime(seconds: number): string {
    const days = Math.floor(seconds / 86_400);
    const hours = Math.floor((seconds % 86_400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);

    if (days > 0) return `${days} d ${hours} h`;
    if (hours > 0) return `${hours} h ${minutes} min`;
    return `${minutes} min`;
}

function ServerDetails() {
    const info = useServerSession(state => state.info);

    if (!info) return null;

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">About the server</h3>
            <dl className="server-info">
                <dt>Version</dt>
                <dd>{info.version}</dd>
                <dt>Running for</dt>
                <dd>{formatUptime(info.uptimeSeconds)}</dd>
                <dt>Library folder</dt>
                <dd>{info.libraryPath ? <code>{info.libraryPath}</code> : "Not set yet"}</dd>
                <dt>Free space</dt>
                <dd>{info.freeSpaceBytes === null ? "Unknown" : formatBytes(info.freeSpaceBytes)}</dd>
            </dl>

            <details className="settings-steps">
                <summary>Startup settings (server.toml)</summary>
                <dl className="server-info">
                    <dt>Listening on</dt>
                    <dd>
                        <code>{info.boot.listen}</code>
                    </dd>
                    <dt>Data folder</dt>
                    <dd>
                        <code>{info.boot.dataDir}</code>
                    </dd>
                    <dt>Database</dt>
                    <dd>
                        <code>{info.boot.databasePath}</code>
                    </dd>
                    <dt>Config file</dt>
                    <dd>{info.boot.configPath ? <code>{info.boot.configPath}</code> : "None (defaults)"}</dd>
                    <dt>HTTPS</dt>
                    <dd>{info.boot.behindProxy ? "Through a reverse proxy" : "No (plain HTTP)"}</dd>
                </dl>
                <p className="settings-card__text settings-card__text--muted">
                    These are read when the server starts. Change them in <code>server.toml</code> on
                    the server and restart it.
                </p>
            </details>
        </div>
    );
}

/* ---------- Library ---------- */

const LIBRARY_MODE_OPTIONS: readonly { value: LibraryMode; label: string }[] = [
    { value: "local", label: "This device's music folder" },
    { value: "server", label: "The server's library" },
];

function LibraryModeChoice() {
    const mode = useServerSession(state => state.libraryMode);
    const settings = useServerSession(state => state.settings);
    const status = useServerSession(state => state.status);
    const offline = useLibraryStore(state => state.offline);
    const noServerLibrary = status.kind === "online" && settings !== null && settings.libraryPath === null;

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Play music from</h3>
            <Segmented
                label="Play music from"
                options={LIBRARY_MODE_OPTIONS}
                value={mode}
                disabled={mode === "local" && noServerLibrary}
                onChange={value => void setLibraryMode(value)}
            />
            <p className="settings-card__text settings-card__text--muted">
                {mode === "server"
                    ? offline
                        ? "The server can't be reached. Showing its songs as of the last connection; only songs saved on this device play."
                        : "Songs, playlists and likes are the server's, shared by every device paired with it, and downloads go into its library. Songs are saved on this device as they play."
                    : noServerLibrary
                      ? "Choose the server's library folder below to play from the server."
                      : "Songs, playlists and likes are this device's own. Switching shows the server's instead; copy this device's to the server below to keep them."}
            </p>
        </div>
    );
}

function formatScanned(ms: number | null): string {
    return ms === null ? "not scanned yet" : `scanned ${formatAgo(ms)}`;
}

function ServerLibrary() {
    const settings = useServerSession(state => state.settings);
    const library = useServerSession(state => state.library);
    const [path, setPath] = useState(settings?.libraryPath ?? "");
    const [browsing, setBrowsing] = useState(false);
    const [saving, setSaving] = useState(false);
    const [fieldError, setFieldError] = useState<string | null>(null);

    useEffect(() => setPath(settings?.libraryPath ?? ""), [settings?.libraryPath]);

    if (!settings) return null;

    const changed = path.trim() !== (settings.libraryPath ?? "");

    const save = async (value: string) => {
        setSaving(true);
        const error = await updateServerSettings({ libraryPath: value.trim() || null });
        setSaving(false);
        setFieldError(error?.message ?? null);

        if (error) return;

        notify(value.trim() ? "Library folder saved; the server is scanning it" : "Library folder cleared");

        // Setting the server's library doesn't change where this device plays
        // and downloads from; offer to, so it isn't missed.
        if (value.trim() && useServerSession.getState().libraryMode === "local") {
            const confirmed = await confirmDialog({
                title: "Use the server's library on this device?",
                message:
                    "This device still plays from, and downloads into, its own music folder. Switch it to the server's library? You can switch back any time under “Play music from”.",
                confirmLabel: "Use the server's library",
            });

            if (confirmed) await setLibraryMode("server");
        }
    };

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Server's library</h3>
            <p className="settings-card__text">
                The folder on the server that songs are read from. Downloads made through the server will
                be saved here too.
            </p>
            <form
                className="settings-row"
                onSubmit={event => {
                    event.preventDefault();
                    if (changed && !saving) void save(path);
                }}
            >
                <input
                    className="text-input settings-row__input"
                    value={path}
                    placeholder="Folder on the server, e.g. D:\Music or /srv/music"
                    spellCheck={false}
                    aria-label="Server library folder"
                    onChange={event => {
                        setPath(event.target.value);
                        setFieldError(null);
                    }}
                />
                <button
                    type="button"
                    className="button button--secondary page__icon-button"
                    onClick={() => setBrowsing(open => !open)}
                >
                    <FolderIcon />
                    Browse…
                </button>
                {changed && (
                    <button type="submit" className="button button--primary" disabled={saving}>
                        {saving ? "Saving…" : "Save"}
                    </button>
                )}
            </form>
            {fieldError && <p className="page__error">{fieldError}</p>}

            {browsing && (
                <ServerFolderBrowser
                    start={path.trim() || settings.libraryPath}
                    onPick={picked => {
                        setBrowsing(false);
                        setPath(picked);
                        void save(picked);
                    }}
                    onClose={() => setBrowsing(false)}
                />
            )}

            {settings.libraryPath && library && (
                <div className="settings-row">
                    <span className="settings-row__status">
                        {library.scanning ? (
                            <>
                                <span className="spinner" aria-hidden="true" />
                                Scanning… {library.trackCount > 0 && pluralize(library.trackCount, "song")}
                            </>
                        ) : (
                            <>
                                {pluralize(library.trackCount, "song")} · {formatScanned(library.scannedAt)}
                            </>
                        )}
                    </span>
                    <button
                        className="button button--secondary"
                        disabled={library.scanning}
                        onClick={() => void rescanServerLibrary()}
                    >
                        Rescan
                    </button>
                </div>
            )}
            {library?.error && <p className="page__error">{library.error}</p>}

            <label className="settings-check">
                <input
                    type="checkbox"
                    checked={settings.watchLibrary}
                    onChange={event => void updateServerSettings({ watchLibrary: event.target.checked })}
                />
                Rescan automatically when files in the folder change
            </label>
        </div>
    );
}

function ServerFolderBrowser({
    start,
    onPick,
    onClose,
}: {
    start: string | null;
    onPick: (path: string) => void;
    onClose: () => void;
}) {
    const [listing, setListing] = useState<DirListing | null>(null);
    const [error, setError] = useState<string | null>(null);

    const open = async (path: string | null) => {
        try {
            setListing(await listServerFolders(path));
            setError(null);
        } catch (failure) {
            // A typed path that doesn't exist: start from the drives instead.
            if (path !== null && failure instanceof ApiError && failure.kind === "notFound") return open(null);
            setError(describeServerError(failure));
        }
    };

    useEffect(() => {
        void open(start);
        // Only the starting folder; navigation happens through `open`.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return (
        <div className="server-browser">
            <div className="server-browser__bar">
                <code className="server-browser__path">{listing?.path ?? "This server"}</code>
                {listing?.path && (
                    <button className="button button--primary" onClick={() => onPick(listing.path!)}>
                        Use this folder
                    </button>
                )}
                <button className="button button--secondary" onClick={onClose}>
                    Cancel
                </button>
            </div>
            {error && <p className="page__error">{error}</p>}
            <ul className="server-browser__list">
                {listing?.path && (
                    <li>
                        <button className="server-browser__item" onClick={() => void open(listing.parent)}>
                            ↑ Up
                        </button>
                    </li>
                )}
                {listing?.entries.map(entry => (
                    <li key={entry.path}>
                        <button className="server-browser__item" onClick={() => void open(entry.path)}>
                            <FolderIcon />
                            {entry.name}
                        </button>
                    </li>
                ))}
                {listing && listing.entries.length === 0 && (
                    <li className="server-browser__empty">No folders here</li>
                )}
            </ul>
        </div>
    );
}

function CopyCollections() {
    const copy = useServerSession(state => state.copyCollections);

    return (
        <>
            <p className="settings-card__text">
                Copies this device's playlists and liked songs to the server, so every device shares
                them. Playlists already copied aren't added twice.
            </p>
            {copy.phase === "copying" ? (
                <span className="settings-row__status">
                    <span className="spinner" aria-hidden="true" />
                    Copying playlists and likes…
                </span>
            ) : copy.phase === "done" ? (
                <div className="settings-row">
                    <span className="settings-row__value">
                        Copied {pluralize(copy.imported, "playlist")}
                        {copy.skipped > 0 && ` (${copy.skipped} already there)`} and{" "}
                        {pluralize(copy.likes, "liked song")}.
                    </span>
                    <button className="button button--secondary" onClick={resetCopyCollections}>
                        Done
                    </button>
                </div>
            ) : (
                <div className="settings-row">
                    <button className="button button--secondary" onClick={() => void copyCollectionsToServer()}>
                        Copy playlists and likes
                    </button>
                    {copy.phase === "error" && <span className="page__error">{copy.message}</span>}
                </div>
            )}
        </>
    );
}

function UploadSongs() {
    const settings = useServerSession(state => state.settings);
    const musicFolder = useLibraryStore(state => state.musicFolder) ?? loadSettings().musicFolder;

    if (!settings?.libraryPath) return null;

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Copy this device's music to the server</h3>
            {musicFolder && <UploadSongFiles musicFolder={musicFolder} />}
            <CopyCollections />
        </div>
    );
}

function UploadSongFiles({ musicFolder }: { musicFolder: string }) {
    const upload = useServerSession(state => state.upload);

    return (
        <>
            <p className="settings-card__text">
                Sends the songs in <code>{musicFolder}</code> that the server doesn't have yet, keeping
                their folders. Songs the server already has are skipped, wherever they are.
            </p>

            {upload.phase === "idle" && (
                <div className="settings-row">
                    <button className="button button--secondary" onClick={() => void findSongsToUpload()}>
                        Check for missing songs
                    </button>
                </div>
            )}

            {upload.phase === "checking" && (
                <span className="settings-row__status">
                    <span className="spinner" aria-hidden="true" />
                    Comparing this device's songs with the server…
                </span>
            )}

            {upload.phase === "ready" && (
                <div className="settings-row">
                    <span className="settings-row__value">
                        {upload.missing.length === 0
                            ? `The server has all ${pluralize(upload.local, "song")} from this device.`
                            : `${pluralize(upload.missing.length, "song")} of ${upload.local} aren't on the server.`}
                    </span>
                    {upload.missing.length > 0 && (
                        <button className="button button--primary" onClick={() => void startUpload()}>
                            Upload {pluralize(upload.missing.length, "song")}
                        </button>
                    )}
                    <button className="button button--secondary" onClick={resetUpload}>
                        {upload.missing.length > 0 ? "Not now" : "Done"}
                    </button>
                </div>
            )}

            {upload.phase === "uploading" && (
                <>
                    <progress
                        className="server-progress"
                        value={upload.progress.done}
                        max={Math.max(upload.progress.total, 1)}
                    />
                    <div className="settings-row">
                        <span className="settings-row__value">
                            {upload.progress.done} of {upload.progress.total}
                            {upload.progress.current && ` · ${upload.progress.current}`}
                        </span>
                        <button className="button button--secondary" onClick={cancelUpload}>
                            Stop
                        </button>
                    </div>
                </>
            )}

            {upload.phase === "done" && (
                <>
                    <div className="settings-row">
                        <span className="settings-row__value">
                            {upload.summary.cancelled ? "Stopped. " : ""}
                            Uploaded {pluralize(upload.summary.uploaded, "song")}
                            {upload.summary.existing > 0 && `, ${upload.summary.existing} already there`}
                            {upload.summary.failures.length > 0 && `, ${upload.summary.failures.length} failed`}.
                        </span>
                        <button className="button button--secondary" onClick={resetUpload}>
                            Done
                        </button>
                    </div>
                    {upload.summary.failures.length > 0 && (
                        <ul className="server-failures">
                            {upload.summary.failures.slice(0, 20).map(failure => (
                                <li key={failure.relativePath}>
                                    <code>{failure.relativePath}</code>: {failure.error}
                                </li>
                            ))}
                        </ul>
                    )}
                </>
            )}

            {upload.phase === "error" && (
                <div className="settings-row">
                    <p className="page__error">{upload.message}</p>
                    <button className="button button--secondary" onClick={resetUpload}>
                        OK
                    </button>
                </div>
            )}
        </>
    );
}

/* ---------- Downloads and trash ---------- */

/** What a naming template makes of an example song, for the hint. */
function exampleName(template: string): string {
    const values: Record<string, string> = {
        albumArtist: "Queen",
        artist: "Queen",
        album: "A Night at the Opera",
        title: "Bohemian Rhapsody",
        year: "1975",
    };

    return template.replace(/\{(\w+)(?::0(\d))?\}/g, (_, name: string, width?: string) => {
        if (name === "track") return width ? "11".padStart(Number(width), "0") : "11";
        if (name === "disc") return width ? "1".padStart(Number(width), "0") : "1";
        return values[name] ?? `{${name}}`;
    });
}

const CONCURRENCY_OPTIONS = Array.from({ length: 8 }, (_, i) => ({ value: i + 1, label: String(i + 1) }));

function ServerDownloads() {
    const settings = useServerSession(state => state.settings);
    const tools = useServerSession(state => state.tools);
    const [template, setTemplate] = useState(settings?.namingTemplate ?? "");
    const [templateError, setTemplateError] = useState<string | null>(null);
    const [updating, setUpdating] = useState(false);

    useEffect(() => setTemplate(settings?.namingTemplate ?? ""), [settings?.namingTemplate]);
    useEffect(() => {
        void loadTools();
    }, []);

    if (!settings) return null;

    const changed = template.trim() !== settings.namingTemplate;

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Downloads</h3>
            <p className="settings-card__text">
                Songs downloaded on any device are saved in the server's library, named like this:
            </p>
            <form
                className="settings-row"
                onSubmit={event => {
                    event.preventDefault();
                    if (!changed) return;
                    void updateServerSettings({ namingTemplate: template.trim() }).then(error => {
                        setTemplateError(error?.message ?? null);
                        if (!error) notify("Naming saved");
                    });
                }}
            >
                <input
                    className="text-input settings-row__input"
                    value={template}
                    spellCheck={false}
                    aria-label="Download naming template"
                    onChange={event => {
                        setTemplate(event.target.value);
                        setTemplateError(null);
                    }}
                />
                {changed && (
                    <button type="submit" className="button button--primary">
                        Save
                    </button>
                )}
            </form>
            {templateError ? (
                <p className="page__error">{templateError}</p>
            ) : (
                <p className="settings-card__text settings-card__text--muted">
                    e.g. <code>{exampleName(template)}.m4a</code>. Use {"{albumArtist}"}, {"{artist}"},{" "}
                    {"{album}"}, {"{title}"}, {"{track:02}"}, {"{disc}"} and {"{year}"}; / makes folders.
                </p>
            )}

            <div className="server-field">
                <span className="server-field__label">At a time</span>
                <Segmented
                    label="Downloads at a time"
                    options={CONCURRENCY_OPTIONS}
                    value={settings.maxConcurrentDownloads}
                    onChange={value => void updateServerSettings({ maxConcurrentDownloads: value })}
                />
            </div>

            <div className="settings-row">
                <span className="settings-row__value">
                    {tools === null
                        ? "…"
                        : tools.ytdlpInstalled
                          ? `yt-dlp ${tools.ytdlpVersion ?? ""} on the server`
                          : "yt-dlp is installed on the server with the first download"}
                    {tools && !tools.jsRuntime && " · no JavaScript runtime (deno or node) on the server; some videos may fail"}
                </span>
                <button
                    className="button button--secondary"
                    disabled={updating}
                    onClick={() => {
                        setUpdating(true);
                        void updateTools().finally(() => setUpdating(false));
                    }}
                >
                    {updating ? "Updating…" : tools?.ytdlpInstalled ? "Update now" : "Install now"}
                </button>
            </div>
            <label className="settings-check">
                <input
                    type="checkbox"
                    checked={settings.ytDlpAutoUpdate}
                    onChange={event => void updateServerSettings({ ytDlpAutoUpdate: event.target.checked })}
                />
                Keep yt-dlp up to date automatically (YouTube changes often break older versions)
            </label>
        </div>
    );
}

const RETENTION_OPTIONS = [7, 30, 90, 365].map(days => ({ value: days, label: `${days} days` }));

function ServerTrash() {
    const settings = useServerSession(state => state.settings);
    const info = useServerSession(state => state.info);
    const [path, setPath] = useState(settings?.trashPath ?? "");
    const [browsing, setBrowsing] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => setPath(settings?.trashPath ?? ""), [settings?.trashPath]);

    if (!settings) return null;

    const changed = path.trim() !== (settings.trashPath ?? "");
    const save = (value: string) =>
        void updateServerSettings({ trashPath: value.trim() || null }).then(failure => {
            setError(failure?.message ?? null);
            if (!failure) notify("Trash folder saved");
        });
    const retention = RETENTION_OPTIONS.some(option => option.value === settings.trashRetentionDays)
        ? RETENTION_OPTIONS
        : [...RETENTION_OPTIONS, { value: settings.trashRetentionDays, label: `${settings.trashRetentionDays} days` }];

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Deleted songs</h3>
            <p className="settings-card__text">
                Songs deleted from the server's library go to its trash folder, where they can be restored
                until they're removed for good.
            </p>
            <form
                className="settings-row"
                onSubmit={event => {
                    event.preventDefault();
                    if (changed) save(path);
                }}
            >
                <input
                    className="text-input settings-row__input"
                    value={path}
                    placeholder={info?.defaultTrashPath ?? "Default: in the server's data folder"}
                    spellCheck={false}
                    aria-label="Server trash folder"
                    onChange={event => {
                        setPath(event.target.value);
                        setError(null);
                    }}
                />
                <button
                    type="button"
                    className="button button--secondary page__icon-button"
                    onClick={() => setBrowsing(open => !open)}
                >
                    <FolderIcon />
                    Browse…
                </button>
                {changed && (
                    <button type="submit" className="button button--primary">
                        Save
                    </button>
                )}
            </form>
            {error && <p className="page__error">{error}</p>}
            {browsing && (
                <ServerFolderBrowser
                    start={path.trim() || settings.trashPath || settings.libraryPath}
                    onPick={picked => {
                        setBrowsing(false);
                        setPath(picked);
                        save(picked);
                    }}
                    onClose={() => setBrowsing(false)}
                />
            )}
            <div className="server-field">
                <span className="server-field__label">Keep for</span>
                <Segmented
                    label="Keep deleted songs for"
                    options={retention}
                    value={settings.trashRetentionDays}
                    onChange={value => void updateServerSettings({ trashRetentionDays: value })}
                />
            </div>
        </div>
    );
}

/* ---------- Offline cache ---------- */

const CACHE_SIZE_OPTIONS = SERVER_CACHE_SIZES_GB.map(size => ({ value: size, label: `${size} GB` }));
const PREFETCH_OPTIONS = Array.from({ length: PREFETCH_COUNT_MAX + 1 }, (_, count) => ({
    value: count,
    label: count === 0 ? "Off" : String(count),
}));

function OfflineCache() {
    const usage = useServerSession(state => state.cacheUsage);
    const [maxGb, setMaxGb] = useState(() => loadSettings().serverCacheMaxGb);
    const [prefetch, setPrefetch] = useState(() => loadSettings().prefetchCount);

    useEffect(() => {
        void loadCacheUsage();
    }, []);

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Songs saved on this device</h3>
            <p className="settings-card__text">
                Server songs are saved here as they play, so they start instantly next time and play
                without a connection. The least recently played go first when space runs out.
            </p>

            <div className="server-field">
                <span className="server-field__label">Space to use</span>
                <Segmented
                    label="Space for saved songs"
                    options={CACHE_SIZE_OPTIONS}
                    value={maxGb}
                    onChange={value => {
                        setMaxGb(value);
                        void setCacheLimit(value);
                    }}
                />
            </div>

            <div className="server-field">
                <span className="server-field__label">Load ahead</span>
                <Segmented
                    label="Upcoming songs to load ahead"
                    options={PREFETCH_OPTIONS}
                    value={prefetch}
                    onChange={value => {
                        setPrefetch(value);
                        mergeSettings({ prefetchCount: value });
                    }}
                />
                <span className="server-field__hint">upcoming songs in the queue</span>
            </div>

            <div className="settings-row">
                <span className="settings-row__value">
                    {usage === null
                        ? "…"
                        : usage.files === 0
                          ? "No songs saved yet"
                          : `${pluralize(usage.files, "song")} saved · ${formatBytes(usage.bytes)}`}
                </span>
                <button
                    className="button button--secondary"
                    disabled={!usage || usage.files === 0}
                    onClick={() => void clearCache().then(() => notify("Saved songs cleared"))}
                >
                    Clear
                </button>
            </div>
        </div>
    );
}
