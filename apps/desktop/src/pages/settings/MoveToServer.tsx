import { useState } from "react";
import { moveToServer } from "../../peer/move-to-server";
import { stepLabel, useServerSession } from "../../server/server-session";
import { confirmDialog } from "../../stores/ui-store";

/**
 * Moving the peer-synced library to a server, for good: a library syncs
 * one way or the other, never both (see move-to-server.ts).
 */
export function MoveToServer() {
    const setup = useServerSession(state => state.setup);
    const [host, setHost] = useState("");
    const [user, setUser] = useState("");
    const [password, setPassword] = useState("");
    const [port, setPort] = useState("22");

    const working = setup.phase === "working";
    const portNumber = Number(port);
    const valid =
        host.trim() !== "" && user.trim() !== "" && Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65536;

    const submit = async () => {
        const ok = await confirmDialog({
            title: "Move this library to a server?",
            message:
                "Every song, playlist, like and deleted song goes to the server, and your devices use it from then on instead of syncing with each other. This can't be switched back.",
            confirmLabel: "Move to the server",
        });
        if (ok && (await moveToServer(host, user, password, portNumber))) setPassword("");
    };

    return (
        <details className="settings-steps">
            <summary>Move this library to a server</summary>
            <p className="settings-card__text settings-card__text--muted">
                For a server (a Linux computer you can log in to over SSH, e.g. through Tailscale) to
                keep the music instead, so your devices don't each need a copy. This computer sends it
                everything; your other devices are asked to join the server when they next sync.
            </p>

            <form
                className="server-form"
                onSubmit={event => {
                    event.preventDefault();
                    if (valid && !working) void submit();
                }}
            >
                <label className="server-form__label" htmlFor="move-host">
                    Address
                </label>
                <input
                    id="move-host"
                    className="text-input server-form__input"
                    value={host}
                    placeholder="e.g. my-server (Tailscale name) or 100.101.102.103"
                    spellCheck={false}
                    autoComplete="off"
                    disabled={working}
                    onChange={event => setHost(event.target.value)}
                />

                <label className="server-form__label" htmlFor="move-user">
                    Username
                </label>
                <input
                    id="move-user"
                    className="text-input server-form__input"
                    value={user}
                    spellCheck={false}
                    autoComplete="username"
                    disabled={working}
                    onChange={event => setUser(event.target.value)}
                />

                <label className="server-form__label" htmlFor="move-password">
                    Password
                </label>
                <input
                    id="move-password"
                    className="text-input server-form__input"
                    type="password"
                    value={password}
                    placeholder="Leave empty if there's none (or with Tailscale SSH)"
                    autoComplete="current-password"
                    disabled={working}
                    onChange={event => setPassword(event.target.value)}
                />

                <label className="server-form__label" htmlFor="move-port">
                    SSH port
                </label>
                <input
                    id="move-port"
                    className="text-input server-form__input server-form__port"
                    value={port}
                    inputMode="numeric"
                    disabled={working}
                    onChange={event => setPort(event.target.value)}
                />

                <div className="settings-row">
                    <button type="submit" className="button button--primary" disabled={!valid || working}>
                        {working ? "Moving…" : "Move to the server"}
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
        </details>
    );
}
