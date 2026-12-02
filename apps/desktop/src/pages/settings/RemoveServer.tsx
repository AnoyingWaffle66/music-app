import { useState } from "react";
import { removeServer, resetRemoval, useRemovalStore, type RemoveChoice } from "../../server/remove-server";
import { useServerSession } from "../../server/server-session";
import { confirmDialog, notify } from "../../stores/ui-store";

/**
 * What "remove" deletes: the server's own folder (`~/.music-server`), and
 * the music only when its folder is inside that one. A music folder chosen
 * elsewhere (`~/Music`, a mounted drive) is left alone.
 */
function deletedText(musicFolder: string | null): string {
    return musicFolder
        ? `The server program and its data are deleted from the server. The music in ${musicFolder} stays there.`
        : "The server program, its data and all the music are deleted from the server.";
}

function choices(musicFolder: string | null): { value: RemoveChoice; title: string; text: string }[] {
    return [
        {
            value: "copyBack",
            title: "Copy everything back, then remove it from the server",
            text: `Songs are copied into this device's music folder, and playlists, likes and deleted songs into this app. Then: ${deletedText(musicFolder)}`,
        },
        {
            value: "wipe",
            title: "Remove it from the server",
            text: `${deletedText(musicFolder)} Only what's already in this device's music folder stays.`,
        },
        {
            value: "leave",
            title: "Just disconnect this device",
            text: "The server keeps running, with everything on it, for your other devices. This device stops using it.",
        },
    ];
}

/** The music folder if it survives removing the server (outside the server's folder), else null. */
function keptMusicFolder(libraryPath: string | null | undefined, dataDir: string | null | undefined): string | null {
    if (!libraryPath || !dataDir) return null;
    const serverDir = dataDir.replace(/\/+$/, "").replace(/\/[^/]+$/, "");
    return libraryPath === serverDir || libraryPath.startsWith(`${serverDir}/`) ? null : libraryPath;
}

/** "Remove server…": what happens to what's on it is asked each time. */
export function RemoveServerButton() {
    const serverName = useServerSession(state => state.connection?.serverName ?? "the server");
    const musicFolder = useServerSession(state =>
        keptMusicFolder(state.library?.libraryPath ?? state.info?.libraryPath, state.info?.boot.dataDir)
    );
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
                        ? `Once it's all copied to this device, ${musicFolder ? "the server's data is" : "the music and data on the server are"} deleted, for every device. This can't be undone.`
                        : `${musicFolder ? "The server's data is" : "The music and data on the server are"} deleted, for every device, without copying ${musicFolder ? "it" : "them"} here first.${musicFolder ? ` The music in ${musicFolder} stays.` : ""} This can't be undone.`,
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
                {choices(musicFolder).map(option => (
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
