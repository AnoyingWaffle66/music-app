import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ServerDevice, SongQuality } from "@music/api-client";
import { pluralize } from "../../format";
import {
    changeServerLibraryDir,
    clearSongCache,
    connectServer,
    loadCacheUsage,
    setCacheLimit,
    setSongQuality,
    refreshServer,
    removeOtherDevice,
    restartServer,
    renameThisDevice,
    setUpServer,
    stepLabel,
    useServerSession,
} from "../../server/server-session";
import { usePeerSession } from "../../peer/peer-session";
import { confirmDialog, notify } from "../../stores/ui-store";
import { CACHE_LIMITS_MB, loadSettings } from "../../settings";
import { Segmented } from "./Segmented";
import { RemoveServerButton } from "./RemoveServer";
import { SyncStatus } from "./SyncStatus";
import { settingsSectionDomId } from "./settings-sections";

export function ServerSection() {
    const connection = useServerSession(state => state.connection);
    const peerSyncing = usePeerSession(state => !!state.status?.enabled);

    return (
        <section className="settings-card" id={settingsSectionDomId("server")}>
            <h2 className="settings-card__title">Server</h2>
            <p className="settings-card__text">
                Keep your music on your own server, so every device shares the same songs, playlists
                and likes, and downloads keep going with this app closed. Without a server, this app
                works from the music folder above.
            </p>

            {connection ? (
                <ConnectedServer />
            ) : peerSyncing ? (
                <p className="settings-card__text settings-card__text--muted">
                    This computer syncs with your other devices directly. To use a server instead, move
                    the library under Sync devices.
                </p>
            ) : (
                <SetupForm />
            )}
        </section>
    );
}

/* ---------- Setting a server up ---------- */

function SetupForm() {
    const setup = useServerSession(state => state.setup);
    const [host, setHost] = useState("");
    const [user, setUser] = useState("");
    const [password, setPassword] = useState("");
    const [port, setPort] = useState("22");
    const [canInstall, setCanInstall] = useState(true);

    useEffect(() => {
        invoke<boolean>("ssh_can_install")
            .then(setCanInstall)
            .catch(() => {});
    }, []);

    const working = setup.phase === "working";
    const portNumber = Number(port);
    const valid =
        host.trim() !== "" && user.trim() !== "" && Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65536;

    const submit = async () => {
        if (await setUpServer(host, user, password, portNumber)) setPassword("");
    };

    return (
        <>
            <p className="settings-card__text">
                Your server is a Linux computer (Intel/AMD) you can log in to over SSH, for example
                through Tailscale. Enter that login: the app installs and runs everything it needs
                there, under your account, and asks which folder to keep the music in. If the server
                is already set up from another device, the same login joins this device to it.
            </p>

            {!canInstall && (
                <div className="settings-callout">
                    This copy of the app doesn't include the server program, so it can join a server
                    set up from another device but can't set up a new one.
                </div>
            )}

            <form
                className="server-form"
                onSubmit={event => {
                    event.preventDefault();
                    if (valid && !working) void submit();
                }}
            >
                <label className="server-form__label" htmlFor="server-host">
                    Address
                </label>
                <input
                    id="server-host"
                    className="text-input server-form__input"
                    value={host}
                    placeholder="e.g. my-server (Tailscale name) or 100.101.102.103"
                    spellCheck={false}
                    autoComplete="off"
                    disabled={working}
                    onChange={event => setHost(event.target.value)}
                />

                <label className="server-form__label" htmlFor="server-user">
                    Username
                </label>
                <input
                    id="server-user"
                    className="text-input server-form__input"
                    value={user}
                    placeholder="Your username on the server"
                    spellCheck={false}
                    autoComplete="username"
                    disabled={working}
                    onChange={event => setUser(event.target.value)}
                />

                <label className="server-form__label" htmlFor="server-password">
                    Password
                </label>
                <input
                    id="server-password"
                    className="text-input server-form__input"
                    type="password"
                    value={password}
                    placeholder="Leave empty if there's none (or with Tailscale SSH)"
                    autoComplete="current-password"
                    disabled={working}
                    onChange={event => setPassword(event.target.value)}
                />
                <p className="settings-card__text settings-card__text--muted">
                    Used once, to give this device its own key on the server. It isn't stored.
                </p>

                <details className="settings-steps">
                    <summary>More</summary>
                    <label className="server-form__label" htmlFor="server-port">
                        SSH port
                    </label>
                    <input
                        id="server-port"
                        className="text-input server-form__input server-form__port"
                        value={port}
                        inputMode="numeric"
                        disabled={working}
                        onChange={event => setPort(event.target.value)}
                    />
                </details>

                <div className="settings-row">
                    <button type="submit" className="button button--primary" disabled={!valid || working}>
                        {working ? "Setting up…" : "Set up server"}
                    </button>
                    {setup.phase === "working" && (
                        <span className="settings-row__status">
                            <span className="spinner" aria-hidden="true" />
                            {stepLabel(setup.step)}
                        </span>
                    )}
                </div>
            </form>

            {setup.phase === "error" && <p className="page__error">{setup.message}</p>}
            {setup.phase === "error" && setup.publicKey && <AddKeyHelp publicKey={setup.publicKey} />}
        </>
    );
}

/** Adds a line to `authorized_keys`, run while logged in to the server. */
function addKeyCommand(publicKey: string): string {
    return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${publicKey}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
}

/**
 * For servers that only accept SSH keys: this device's key, to add from a
 * computer that can already log in. The next try signs in with it.
 */
function AddKeyHelp({ publicKey }: { publicKey: string }) {
    const command = addKeyCommand(publicKey);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(command);
            notify("Command copied");
        } catch {
            notify("Couldn't copy. Select the command and copy it instead.");
        }
    };

    return (
        <div className="settings-callout server-key-help">
            <p className="settings-card__text">
                On a computer that can already log in to the server, log in and run this command. It
                lets this device in with its own key. Then press <strong>Set up server</strong> again.
            </p>
            <pre className="server-key-help__command">{command}</pre>
            <div className="settings-row">
                <button type="button" className="button button--secondary" onClick={() => void copy()}>
                    Copy command
                </button>
            </div>
        </div>
    );
}

/* ---------- A server that's set up ---------- */

function StatusDot({ online }: { online: boolean }) {
    return <span className={`server-dot ${online ? "server-dot--online" : "server-dot--offline"}`} aria-hidden="true" />;
}

function ConnectedServer() {
    const connection = useServerSession(state => state.connection)!;
    const status = useServerSession(state => state.status);
    const error = useServerSession(state => state.error);
    const version = useServerSession(state => state.info?.version);
    const folderProblem = useServerSession(state => state.library?.folderProblem ?? null);

    useEffect(() => {
        void refreshServer();
        void loadCacheUsage();
    }, []);

    const where = `${connection.user}@${connection.host}${connection.port === 22 ? "" : `:${connection.port}`}`;

    return (
        <>
            <div className="settings-row">
                <span className="settings-row__value server-status">
                    {status.kind === "online" ? (
                        <>
                            <StatusDot online />
                            Connected to <strong>{connection.serverName}</strong>
                            <span className="server-status__meta">
                                {where}
                                {version && ` · v${version}`}
                            </span>
                        </>
                    ) : status.kind === "connecting" ? (
                        <>
                            <span className="spinner" aria-hidden="true" />
                            {stepLabel(status.step)}
                            <span className="server-status__meta">{where}</span>
                        </>
                    ) : (
                        <>
                            <StatusDot online={false} />
                            Offline: <strong>{connection.serverName}</strong> can't be reached
                            <span className="server-status__meta">
                                {status.kind === "offline" ? status.message : where} Changes sync when it's back.
                            </span>
                        </>
                    )}
                </span>
                {status.kind === "offline" && (
                    <button className="button button--secondary" onClick={() => void connectServer()}>
                        Try again
                    </button>
                )}
                {status.kind === "online" && (
                    <button
                        className="button button--secondary"
                        onClick={() => void restartServer().then(ok => ok && notify("Server restarted"))}
                    >
                        Restart server
                    </button>
                )}
            </div>

            {error && <p className="page__error">{error}</p>}

            {folderProblem && status.kind === "online" && (
                <p className="page__error">
                    {folderProblem} If the songs don't come back once the drive is remounted, restart the server.
                </p>
            )}

            <SyncStatus />

            {status.kind === "online" && <DeviceList />}

            <Storage />

            <RemoveServerButton />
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
                    <button type="button" className="button button--secondary" onClick={() => void removeDevice(device)}>
                        Remove
                    </button>
                </>
            )}
        </li>
    );
}

function DeviceList() {
    const devices = useServerSession(state => state.devices);

    if (!devices) return null;

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Devices</h3>
            <p className="settings-card__text settings-card__text--muted">
                Every device paired with the server shares its music, playlists and likes. To unpair
                this device, use Remove server below. To unpair another one, such as a lost or old
                device, press Remove next to it here; it doesn't need to be on hand.
            </p>
            <ul className="server-devices">
                {devices.map(device => (
                    <DeviceRow key={device.id} device={device} />
                ))}
            </ul>
        </div>
    );
}

async function removeDevice(device: ServerDevice): Promise<void> {
    const ok = await confirmDialog({
        title: `Remove “${device.name}”?`,
        message:
            "It loses access to the server right away. To use the server on it again, pair it with a new code.",
        confirmLabel: "Remove",
        destructive: true,
    });

    if (ok && (await removeOtherDevice(device.id))) notify(`Removed “${device.name}”`);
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

function Storage() {
    const info = useServerSession(state => state.info);
    const library = useServerSession(state => state.library);
    const cache = useServerSession(state => state.cacheUsage);
    const online = useServerSession(state => state.status.kind === "online");
    const libraryPath = library?.libraryPath ?? info?.libraryPath ?? null;

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Storage</h3>
            <dl className="server-info">
                {libraryPath && (
                    <>
                        <dt>Music folder</dt>
                        <dd className="server-info__folder">
                            <code>{libraryPath}</code>
                            {online && (
                                <button
                                    className="button button--secondary"
                                    onClick={() =>
                                        void changeServerLibraryDir().then(ok => ok && notify("Music folder changed"))
                                    }
                                >
                                    Change…
                                </button>
                            )}
                        </dd>
                    </>
                )}
                {library && (
                    <>
                        <dt>On the server</dt>
                        <dd>
                            {pluralize(library.trackCount, "song")}
                            {info?.freeSpaceBytes != null && ` · ${formatBytes(info.freeSpaceBytes)} free`}
                        </dd>
                    </>
                )}
                <dt>Downloaded here</dt>
                <dd>
                    {cache === null
                        ? "…"
                        : cache.pinnedFiles === 0
                          ? "None yet. Use Download on a playlist, or Keep on this device on a song, to play it without a connection."
                          : `${pluralize(cache.pinnedFiles, "song")} · ${formatBytes(cache.pinnedBytes)}`}
                </dd>
                <dt>Saved from playing</dt>
                <dd className="server-info__folder">
                    <span>
                        {cache === null
                            ? "…"
                            : `${pluralize(cache.files, "song")} · ${formatBytes(cache.bytes)} (oldest cleared as needed)`}
                    </span>
                    {cache !== null && cache.files > 0 && (
                        <button className="button button--secondary" onClick={() => void clearCache()}>
                            Clear…
                        </button>
                    )}
                </dd>
                <dt>Keep at most</dt>
                <dd>
                    <CacheLimit />
                </dd>
                <dt>Song quality</dt>
                <dd>
                    <SongQualityChoice canConvert={info?.canConvertSongs} />
                </dd>
            </dl>
        </div>
    );
}

async function clearCache(): Promise<void> {
    const ok = await confirmDialog({
        title: "Clear songs saved from playing?",
        message:
            "They're downloaded again when played. Downloaded playlists and songs kept on this device stay.",
        confirmLabel: "Clear",
    });

    if (!ok) return;

    try {
        await clearSongCache();
        notify("Cleared songs saved from playing");
    } catch (error) {
        notify(`Couldn't clear them: ${error}`);
    }
}

const AUTOMATIC = "auto";

function formatLimit(mb: number): string {
    return mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`;
}

const CACHE_LIMIT_OPTIONS = [
    { value: AUTOMATIC, label: "Automatic" },
    ...CACHE_LIMITS_MB.map(mb => ({ value: String(mb), label: formatLimit(mb) })),
];

const SONG_QUALITY_OPTIONS: { value: SongQuality; label: string }[] = [
    { value: "original", label: "Original" },
    { value: "small", label: "Smaller" },
];

/** Songs from the server as they are, or smaller copies for a slow link. */
function SongQualityChoice({ canConvert }: { canConvert: boolean | undefined }) {
    const [quality, setQuality] = useState(() => loadSettings().songQuality);

    return (
        <div className="server-cache-limit">
            <Segmented
                label="Song quality"
                options={SONG_QUALITY_OPTIONS}
                value={quality}
                onChange={value => {
                    const chosen = value as SongQuality;
                    setQuality(chosen);
                    void setSongQuality(chosen);
                }}
            />
            <span className="server-field__hint">
                {quality === "small" && canConvert === false
                    ? "The server can’t make smaller copies: install ffmpeg on it (for example sudo apt install ffmpeg). Until then songs come as they are."
                    : "Smaller: songs come at 128 kbps, so they download several times faster on a slow connection, at a little less quality. Songs already saved here stay as they are."}
            </span>
        </div>
    );
}

/** How much the songs saved from playing may take. */
function CacheLimit() {
    const [limit, setLimit] = useState(() => loadSettings().cacheLimitMb);

    return (
        <div className="server-cache-limit">
            <Segmented
                label="Most the songs saved from playing may take"
                options={CACHE_LIMIT_OPTIONS}
                value={limit === null ? AUTOMATIC : String(limit)}
                onChange={value => {
                    const mb = value === AUTOMATIC ? null : Number(value);

                    setLimit(mb);
                    void setCacheLimit(mb);
                }}
            />
            <span className="server-field__hint">
                {limit === null
                    ? "A fifth of the free disk space, between 1 and 10 GB."
                    : "The least recently played are cleared first."}
            </span>
        </div>
    );
}
