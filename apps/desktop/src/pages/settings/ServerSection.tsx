import { useEffect, useState } from "react";
import { ApiError, isLocalNetworkUrl, normalizeServerUrl, type ServerDevice } from "@music/api-client";
import {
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
import { confirmDialog, notify } from "../../stores/ui-store";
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

            <p className="settings-card__text settings-card__text--muted">
                For now pairing connects this device only; your library, playlists and downloads still
                live on this device. They move to the server in an upcoming update.
            </p>

            {error && <p className="page__error">{error}</p>}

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
