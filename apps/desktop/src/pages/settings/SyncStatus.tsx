import { useEffect } from "react";
import { pluralize } from "../../format";
import { updatePending, useSyncStore } from "../../server/sync";
import { useServerSession } from "../../server/server-session";

/** What's syncing with the server. There's nothing to press: it's automatic. */
export function SyncStatus() {
    const running = useSyncStore(state => state.running);
    const step = useSyncStore(state => state.step);
    const upload = useSyncStore(state => state.upload);
    const pending = useSyncStore(state => state.pending);
    const error = useSyncStore(state => state.error);
    const online = useServerSession(state => state.status.kind === "online");

    useEffect(updatePending, []);

    let text: string;

    if (running) {
        text = upload ? `Uploading this device's songs: ${upload.done} of ${upload.total}…` : step ?? "Syncing…";
    } else if (pending > 0) {
        text = `${pluralize(pending, "change")} to playlists and likes will sync when the server is back.`;
    } else if (online) {
        text = "Everything is in sync.";
    } else {
        return null;
    }

    return (
        <div className="settings-row">
            <span className="settings-row__status">
                {running && <span className="spinner" aria-hidden="true" />}
                {text}
            </span>
            {error && !running && <span className="page__error">Last sync failed: {error}</span>}
        </div>
    );
}
