import { useEffect, useState } from "react";
import {
    addPeerAddress,
    allowThroughFirewall,
    checkFirewall,
    closePairing,
    finishMove,
    joinPeerLibrary,
    leavePeerSync,
    openPairing,
    refreshPeerStatus,
    removePeerAddress,
    removePeerDevice,
    renamePeerDevice,
    startPeerSync,
    usePeerSession,
    watchPairableDevices,
    type PeerDevice,
} from "../../peer/peer-session";
import { useServerSession } from "../../server/server-session";
import { confirmDialog, notify } from "../../stores/ui-store";
import { MoveToServer } from "./MoveToServer";
import { settingsSectionDomId } from "./settings-sections";

/**
 * Sync devices: this computer and the person's other devices on the same
 * network keep one library, with no server.
 */
export function PeerSection() {
    const hasServer = useServerSession(state => state.connection !== null);
    const status = usePeerSession(state => state.status);
    const error = usePeerSession(state => state.error);
    const listening = status !== null;

    // The node only starts once the person starts or joins a library: that's
    // when Windows asks about the network, so the question makes sense then.
    // Once it listens, see whether Windows is keeping the others out.
    useEffect(() => {
        if (!listening || hasServer) return;
        void checkFirewall();
        const recheck = () => void checkFirewall();
        window.addEventListener("focus", recheck);
        return () => window.removeEventListener("focus", recheck);
    }, [listening, hasServer]);

    return (
        <section className="settings-card" id={settingsSectionDomId("devices")}>
            <h2 className="settings-card__title">Sync devices</h2>
            <p className="settings-card__text">
                Keep this computer and your phone (or another computer) in step with no server: songs,
                playlists, likes and deleted songs sync whenever they're on the same network. This
                computer keeps every song; a phone keeps the playlists you download on it.
            </p>

            {!hasServer && <FirewallNotice />}

            {hasServer && status?.enabled && status.movedToServer ? (
                <Moved />
            ) : hasServer ? (
                <p className="settings-card__text settings-card__text--muted">
                    Not available while this device uses a server: the server already keeps every device in
                    step.
                </p>
            ) : status?.enabled ? (
                <Enabled />
            ) : (
                <NotEnabled />
            )}

            {error && <p className="page__error">{error}</p>}
        </section>
    );
}

/* ---------- Windows Firewall ---------- */

const ON_WINDOWS = navigator.userAgent.includes("Windows");

/** Windows keeps the other devices out: offer to let them in. */
function FirewallNotice() {
    const firewall = usePeerSession(state => state.firewall);
    const allowing = usePeerSession(state => state.allowingFirewall);

    if (!firewall?.blocked) return null;

    return (
        <div className="settings-callout">
            <p className="settings-card__text">
                Windows Firewall is keeping your other devices from finding and reaching this computer
                {firewall.publicNetwork ? " on this network (Windows has it set as public)" : ""}. Allow
                Music Player through it to sync here; Windows asks for permission first.
            </p>
            <div className="settings-row">
                <button
                    className="button button--primary"
                    disabled={allowing}
                    onClick={() => void allowThroughFirewall().then(ok => ok && notify("Your other devices can reach this computer now"))}
                >
                    {allowing ? "Waiting for Windows…" : "Allow"}
                </button>
            </div>
        </div>
    );
}

/** Before the node first listens: what Windows is about to ask. */
function FirewallHint() {
    if (!ON_WINDOWS) return null;
    return (
        <p className="settings-card__text settings-card__text--muted">
            Windows may ask whether Music Player can use the network. Tick both private and public
            networks so your devices can find each other on any Wi-Fi.
        </p>
    );
}

/* ---------- Moved to the server ---------- */

/** After the move: this computer keeps telling the other devices until each has heard. */
function Moved() {
    const status = usePeerSession(state => state.status)!;
    const waiting = status.devices.filter(
        device =>
            !device.thisDevice &&
            (device.lastSyncAt === null || Date.parse(device.lastSyncAt) < Date.parse(status.movedToServer!.at)),
    );

    return (
        <div className="server-group">
            <p className="settings-card__text">
                This library moved to the server. This computer tells your other devices when they're
                next on the same network, so they can join it
                {waiting.length > 0 ? `: still waiting for ${waiting.map(device => device.name).join(", ")}.` : "."}
            </p>
            <div className="settings-row">
                <button className="button button--secondary" onClick={() => void finishMove().then(() => notify("Stopped"))}>
                    Stop telling them
                </button>
            </div>
        </div>
    );
}

/* ---------- Not syncing yet ---------- */

function NotEnabled() {
    const busy = usePeerSession(state => state.busy);
    const listening = usePeerSession(state => state.status !== null);
    const [joining, setJoining] = useState(false);

    return (
        <>
            {!listening && <FirewallHint />}
            <div className="server-group">
                <h3 className="settings-card__subtitle">Start here</h3>
                <p className="settings-card__text settings-card__text--muted">
                    Starts a library on this computer from its playlists, likes and songs. Then add your
                    other devices to it.
                </p>
                <div className="settings-row">
                    <button
                        className="button button--primary"
                        disabled={busy}
                        onClick={() => void startPeerSync().then(ok => ok && notify("Syncing is on. Add a device next."))}
                    >
                        Start syncing
                    </button>
                </div>
            </div>

            {joining ? (
                <JoinForm />
            ) : (
                <div className="server-group">
                    <h3 className="settings-card__subtitle">Or join another device</h3>
                    <p className="settings-card__text settings-card__text--muted">
                        When another device already syncs, add this computer to its library.
                    </p>
                    <div className="settings-row">
                        <button className="button button--secondary" disabled={busy} onClick={() => setJoining(true)}>
                            Join another device…
                        </button>
                    </div>
                </div>
            )}
        </>
    );
}

function JoinForm() {
    const busy = usePeerSession(state => state.busy);
    const pairable = usePeerSession(state => state.pairable);
    const [address, setAddress] = useState("");
    const [code, setCode] = useState("");

    useEffect(() => watchPairableDevices(), []);

    const valid = address.trim() !== "" && code.replace(/[^A-Za-z0-9]/g, "").length === 8;

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Or join another device</h3>
            <p className="settings-card__text settings-card__text--muted">
                On the other device, open Sync devices and choose Add a device. It shows a code. This
                computer's playlists, likes and songs are added to that library.
            </p>

            {pairable.length > 0 && (
                <ul className="server-devices">
                    {pairable.map(device => (
                        <li key={device.deviceId} className="server-devices__row">
                            <span className="server-devices__name">{device.name || "Unnamed device"}</span>
                            <span className="server-devices__meta">{device.address}</span>
                            <button
                                type="button"
                                className="button button--secondary"
                                disabled={busy}
                                onClick={() => setAddress(device.address)}
                            >
                                {address === device.address ? "Chosen" : "Choose"}
                            </button>
                        </li>
                    ))}
                </ul>
            )}

            <form
                className="server-form"
                onSubmit={event => {
                    event.preventDefault();
                    if (valid && !busy) void joinPeerLibrary(address, code);
                }}
            >
                <label className="server-form__label" htmlFor="peer-address">
                    Device address
                </label>
                <input
                    id="peer-address"
                    className="text-input server-form__input"
                    value={address}
                    placeholder={pairable.length > 0 ? "Choose a device above, or type its address" : "e.g. 192.168.1.20:47821"}
                    spellCheck={false}
                    autoComplete="off"
                    disabled={busy}
                    onChange={event => setAddress(event.target.value)}
                />

                <label className="server-form__label" htmlFor="peer-code">
                    Code
                </label>
                <input
                    id="peer-code"
                    className="text-input server-form__input"
                    value={code}
                    placeholder="ABCD-EFGH"
                    spellCheck={false}
                    autoComplete="off"
                    maxLength={9}
                    disabled={busy}
                    onChange={event => setCode(event.target.value.toUpperCase())}
                />

                <div className="settings-row">
                    <button type="submit" className="button button--primary" disabled={!valid || busy}>
                        {busy ? "Joining…" : "Join"}
                    </button>
                </div>
            </form>
        </div>
    );
}

/* ---------- Syncing ---------- */

function Enabled() {
    const status = usePeerSession(state => state.status)!;
    const receiving = usePeerSession(state => state.receiving);

    // Online states and sync times age; refresh while Settings is open.
    useEffect(() => {
        const timer = setInterval(() => void refreshPeerStatus(), 10_000);
        return () => clearInterval(timer);
    }, []);

    return (
        <>
            {status.movedToServer && (
                <div className="settings-callout">
                    This library moved to a server ({status.movedToServer.host}). Stop syncing here, then
                    set that server up in Server above with your login there.
                </div>
            )}

            {receiving && (
                <p className="settings-row__status">
                    <span className="spinner" aria-hidden="true" />
                    Getting songs from your other devices: {receiving.done + 1} of {receiving.total}
                </p>
            )}

            <div className="server-group">
                <h3 className="settings-card__subtitle">Devices</h3>
                <ul className="server-devices">
                    {status.devices.map(device => (
                        <DeviceRow key={device.id} device={device} />
                    ))}
                </ul>
            </div>

            <AddDevice />

            <Addresses />

            <MoveToServer />

            <div className="server-group">
                <h3 className="settings-card__subtitle">Stop syncing</h3>
                <p className="settings-card__text settings-card__text--muted">
                    This computer keeps the library as it is now, as its own. The other devices keep
                    syncing with each other.
                </p>
                <div className="settings-row">
                    <button className="button button--secondary" onClick={() => void stopSyncing()}>
                        Stop syncing…
                    </button>
                </div>
            </div>
        </>
    );
}

async function stopSyncing(): Promise<void> {
    const ok = await confirmDialog({
        title: "Stop syncing with your other devices?",
        message:
            "This computer keeps its playlists, likes and songs. To be removed from the others' list too, remove it there.",
        confirmLabel: "Stop syncing",
        destructive: true,
    });

    if (ok && (await leavePeerSync())) notify("Stopped syncing");
}

function formatSync(device: PeerDevice): string {
    if (device.online) return device.lastSyncAt ? "Online · synced" : "Online";
    if (!device.lastSyncAt) return "Not reached yet";

    const seconds = Math.max(0, (Date.now() - Date.parse(device.lastSyncAt)) / 1000);
    if (seconds < 3600) return `Last synced ${Math.max(1, Math.round(seconds / 60))} min ago`;
    if (seconds < 86_400) return `Last synced ${Math.round(seconds / 3600)} h ago`;
    return `Last synced ${Math.round(seconds / 86_400)} days ago`;
}

function DeviceRow({ device }: { device: PeerDevice }) {
    const [name, setName] = useState(device.name);
    const changed = name.trim() !== "" && name.trim() !== device.name;

    useEffect(() => setName(device.name), [device.name]);

    if (device.thisDevice) {
        return (
            <li className="server-devices__row">
                <form
                    className="server-devices__rename"
                    onSubmit={event => {
                        event.preventDefault();
                        if (changed) void renamePeerDevice(name).then(ok => ok && notify("Device renamed"));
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
            </li>
        );
    }

    return (
        <li className="server-devices__row">
            <span className={`server-dot ${device.online ? "server-dot--online" : "server-dot--offline"}`} aria-hidden="true" />
            <span className="server-devices__name">{device.name}</span>
            <span className="server-devices__meta" title={device.error ?? undefined}>
                {formatSync(device)}
            </span>
            <button type="button" className="button button--secondary" onClick={() => void removeDevice(device)}>
                Remove
            </button>
        </li>
    );
}

async function removeDevice(device: PeerDevice): Promise<void> {
    const ok = await confirmDialog({
        title: `Remove “${device.name}”?`,
        message:
            "It stops syncing with this library right away and keeps what it has. To add it again, pair it with a new code.",
        confirmLabel: "Remove",
        destructive: true,
    });

    if (ok) {
        await removePeerDevice(device.id);
        notify(`Removed “${device.name}”`);
    }
}

function AddDevice() {
    const status = usePeerSession(state => state.status)!;
    const busy = usePeerSession(state => state.busy);

    // A code is only good while Settings shows it.
    useEffect(() => () => void closePairing(), []);

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Add a device</h3>
            {status.pairingCode ? (
                <>
                    <p className="settings-card__text">
                        On the other device, open Sync devices, choose this computer (or type its address)
                        and enter this code:
                    </p>
                    <p className="peer-code" aria-label="Pairing code">
                        {status.pairingCode}
                    </p>
                    <p className="settings-card__text settings-card__text--muted">
                        This computer's address: {status.addresses.join(" or ") || `port ${status.port}`}.
                        The code works for 10 minutes and a few tries.
                    </p>
                    <div className="settings-row">
                        <button className="button button--secondary" onClick={() => void closePairing()}>
                            Done
                        </button>
                    </div>
                </>
            ) : (
                <div className="settings-row">
                    <button className="button button--secondary" disabled={busy} onClick={() => void openPairing()}>
                        Add a device…
                    </button>
                </div>
            )}
        </div>
    );
}

/** Addresses typed in, for networks where devices can't find each other. */
function Addresses() {
    const status = usePeerSession(state => state.status)!;
    const [address, setAddress] = useState("");

    return (
        <details className="settings-steps">
            <summary>Devices can't find each other?</summary>
            <p className="settings-card__text settings-card__text--muted">
                Some networks (guest Wi-Fi, some routers) keep devices from seeing each other. If both are
                on the same network anyway, add the other device's address here (it's shown under Add a
                device on that device). This computer's: {status.addresses.join(", ") || `port ${status.port}`}.
            </p>
            {status.manualAddresses.length > 0 && (
                <ul className="server-devices">
                    {status.manualAddresses.map(saved => (
                        <li key={saved} className="server-devices__row">
                            <span className="server-devices__name">{saved}</span>
                            <button
                                type="button"
                                className="button button--secondary"
                                onClick={() => void removePeerAddress(saved)}
                            >
                                Remove
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            <form
                className="settings-row"
                onSubmit={event => {
                    event.preventDefault();
                    if (address.trim()) void addPeerAddress(address).then(ok => ok && setAddress(""));
                }}
            >
                <input
                    className="text-input server-form__input"
                    value={address}
                    placeholder="e.g. 192.168.1.30:47821"
                    spellCheck={false}
                    onChange={event => setAddress(event.target.value)}
                />
                <button type="submit" className="button button--secondary" disabled={!address.trim()}>
                    Add
                </button>
            </form>
        </details>
    );
}
