import { useEffect, useRef, useState } from "react";
import type { DevicePlayback } from "@music/api-client";
import { formatDuration } from "../../format";
import { usePlayback } from "../../playback-context";
import {
    livePosition,
    loadDevices,
    playHere,
    sendRemoteCommand,
    useDevicesStore,
} from "../../server/playback-sync";
import { useLibraryStore } from "../../stores/library-store";
import { CoverArt } from "../cover-art/CoverArt";
import { IconButton } from "../icon-button/IconButton";
import { DevicesIcon, NextIcon, PauseFilledIcon, PlayFilledIcon, PreviousIcon } from "../icons/icons";
import "./DevicesButton.css";

/** Re-renders every second while something plays, so positions move. */
function useTicking(active: boolean): number {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        if (!active) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [active]);

    return now;
}

function DeviceRow({ device, now }: { device: DevicePlayback; now: number }) {
    const { controller } = usePlayback();
    const byId = useLibraryStore(state => state.byId);
    const state = device.state;
    const track = state?.trackId ? byId.get(state.trackId) ?? null : null;
    const remote = device.online && state?.trackId;

    return (
        <li className="devices__row">
            <div className="devices__head">
                <span className={`devices__dot ${device.online ? "devices__dot--online" : ""}`} aria-hidden="true" />
                <span className="devices__name">{device.deviceName}</span>
                {!device.online && <span className="devices__meta">offline</span>}
            </div>

            {state?.trackId ? (
                <div className="devices__now">
                    {track && <CoverArt trackUri={track.uri} width={40} height={40} />}
                    <div className="devices__track">
                        <span className="devices__title">{track?.title ?? "A song not in this library"}</span>
                        <span className="devices__meta">
                            {track?.artist ?? ""}
                            {track?.artist ? " · " : ""}
                            {state.playing && device.online ? "playing" : "paused"} at{" "}
                            {formatDuration(livePosition(state, now))}
                            {state.duration > 0 && ` / ${formatDuration(state.duration)}`}
                        </span>
                    </div>
                </div>
            ) : (
                <span className="devices__meta">Nothing playing</span>
            )}

            {state?.trackId && (
                <div className="devices__actions">
                    {remote && (
                        <>
                            <IconButton label={`Previous on ${device.deviceName}`} onClick={() => void sendRemoteCommand(device, { kind: "previous" })}>
                                <PreviousIcon />
                            </IconButton>
                            <IconButton
                                label={state.playing ? `Pause on ${device.deviceName}` : `Play on ${device.deviceName}`}
                                onClick={() => void sendRemoteCommand(device, { kind: state.playing ? "pause" : "play" })}
                            >
                                {state.playing ? <PauseFilledIcon /> : <PlayFilledIcon />}
                            </IconButton>
                            <IconButton label={`Next on ${device.deviceName}`} onClick={() => void sendRemoteCommand(device, { kind: "next" })}>
                                <NextIcon />
                            </IconButton>
                        </>
                    )}
                    <button
                        className="button button--secondary devices__here"
                        disabled={!track}
                        title={track ? undefined : "This song isn't in this device's library"}
                        onClick={() => void playHere(controller, device)}
                    >
                        Play here
                    </button>
                </div>
            )}
        </li>
    );
}

/**
 * The bottom bar's devices button (server mode): what the other devices
 * paired with the server play, with remote controls and "Play here".
 */
export function DevicesButton() {
    const fromServer = useLibraryStore(state => state.source === "server");
    const devices = useDevicesStore(state => state.devices);
    const loading = useDevicesStore(state => state.loading);
    const error = useDevicesStore(state => state.error);
    const [open, setOpen] = useState(false);
    const panel = useRef<HTMLDivElement>(null);

    const others = devices.filter(device => !device.current);
    const now = useTicking(open && others.some(device => device.state?.playing));
    const playingElsewhere = others.some(device => device.online && device.state?.playing);

    useEffect(() => {
        if (open) void loadDevices();
    }, [open]);

    // Close on a click outside or Escape.
    useEffect(() => {
        if (!open) return;

        const onPointer = (event: PointerEvent) => {
            if (!panel.current?.contains(event.target as Node)) setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") setOpen(false);
        };

        document.addEventListener("pointerdown", onPointer);
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("pointerdown", onPointer);
            document.removeEventListener("keydown", onKey);
        };
    }, [open]);

    if (!fromServer) return null;

    return (
        <div className="devices" ref={panel}>
            <IconButton
                label="Devices"
                className={playingElsewhere ? "devices__button devices__button--busy" : "devices__button"}
                active={open}
                onClick={() => setOpen(value => !value)}
            >
                <DevicesIcon />
            </IconButton>

            {open && (
                <div className="devices__panel" role="dialog" aria-label="Your devices">
                    <h2 className="devices__heading">Your devices</h2>
                    {error && <p className="page__error">{error}</p>}
                    {others.length === 0 ? (
                        <p className="devices__meta devices__empty">
                            {loading ? "Loading…" : "No other devices are paired with the server."}
                        </p>
                    ) : (
                        <ul className="devices__list">
                            {others.map(device => (
                                <DeviceRow key={device.deviceId} device={device} now={now} />
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    );
}
