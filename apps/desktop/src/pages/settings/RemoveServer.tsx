import { useState } from "react";
import { removeServer, resetRemoval, useRemovalStore, type RemoveChoice } from "../../server/remove-server";
import { useServerSession } from "../../server/server-session";
import { confirmDialog, notify } from "../../stores/ui-store";

const CHOICES: { value: RemoveChoice; title: string; text: string }[] = [
    {
        value: "copyBack",
        title: "Copy everything back, then remove it from the server",
        text: "Songs are copied into this device's music folder, and playlists, likes and deleted songs into this app. Then the server program, its data and all the music are deleted from the server.",
    },
    {
        value: "wipe",
        title: "Remove it from the server",
        text: "The server program, its data and all the music are deleted from the server. Only what's already in this device's music folder stays.",
    },
    {
        value: "leave",
        title: "Just disconnect this device",
        text: "The server keeps running, with everything on it, for your other devices. This device stops using it.",
    },
];

/** "Remove server…": what happens to what's on it is asked each time. */
export function RemoveServerButton() {
    const serverName = useServerSession(state => state.connection?.serverName ?? "the server");
    const removal = useRemovalStore();
    const [open, setOpen] = useState(false);
    const [choice, setChoice] = useState<RemoveChoice>("copyBack");

    const working = removal.phase === "working";

    const confirmAndRemove = async () => {
        if (choice !== "leave") {
            const confirmed = await confirmDialog({
                title: `Delete everything on ${serverName}?`,
                message:
                    choice === "copyBack"
                        ? "Once it's all copied to this device, the music and data on the server are deleted, for every device. This can't be undone."
                        : "The music and data on the server are deleted, for every device, without copying them here first. This can't be undone.",
                confirmLabel: "Delete from the server",
                destructive: true,
            });

            if (!confirmed) return;
        }

        if (await removeServer(choice)) {
            notify(choice === "leave" ? "This device left the server" : "The server was removed");
        }
    };

    if (!open) {
        return (
            <div className="server-group">
                <div className="settings-row">
                    <button className="button button--secondary" onClick={() => setOpen(true)}>
                        Remove server…
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="server-group">
            <h3 className="settings-card__subtitle">Remove the server from this device</h3>

            <div className="server-remove" role="radiogroup" aria-label="What happens to what's on the server">
                {CHOICES.map(option => (
                    <label
                        key={option.value}
                        className={`server-remove__choice ${choice === option.value ? "server-remove__choice--selected" : ""}`}
                    >
                        <input
                            type="radio"
                            name="remove-server"
                            value={option.value}
                            checked={choice === option.value}
                            disabled={working}
                            onChange={() => setChoice(option.value)}
                        />
                        <span>
                            <strong>{option.title}</strong>
                            <span className="server-remove__text">{option.text}</span>
                        </span>
                    </label>
                ))}
            </div>

            {removal.phase === "working" ? (
                <div className="settings-row">
                    <span className="settings-row__status">
                        <span className="spinner" aria-hidden="true" />
                        {removal.step}
                        {removal.progress && ` ${removal.progress.done} of ${removal.progress.total}`}
                    </span>
                </div>
            ) : (
                <div className="settings-row">
                    <button
                        className={`button ${choice === "leave" ? "button--primary" : "button--danger"}`}
                        onClick={() => void confirmAndRemove()}
                    >
                        {choice === "leave" ? "Disconnect" : "Remove"}
                    </button>
                    <button
                        className="button button--secondary"
                        onClick={() => {
                            setOpen(false);
                            resetRemoval();
                        }}
                    >
                        Cancel
                    </button>
                </div>
            )}

            {removal.phase === "error" && <p className="page__error">{removal.message}</p>}
        </div>
    );
}
