import { scanProgressDisplay, type ScanProgress } from "@music/shared-types";
import { useLibraryScanProgress } from "../../music-library";
import { useServerSession } from "../../server/server-session";
import "./library-scan.css";

function ScanBars({ label, progress }: { label: string; progress: ScanProgress }) {
    const display = scanProgressDisplay(progress);
    return (
        <div className="library-scan__group" aria-label={label}>
            <div className="library-scan__detail">
                <span>{label}</span>
                <span>{display.overall}%</span>
            </div>
            <progress max={100} value={display.overall} aria-label={label} />
            <div className="library-scan__detail library-scan__phase">
                <span>{display.label}</span>
                <span>{display.count}</span>
            </div>
            <progress max={100} value={display.phase ?? undefined} aria-label={display.label} />
        </div>
    );
}

export function LibraryScanBars({ serverOnly = false }: { serverOnly?: boolean }) {
    const local = useLibraryScanProgress(state => state.local);
    const server = useLibraryScanProgress(state => state.server);
    const online = useServerSession(state => state.status.kind === "online");
    if ((serverOnly || !local) && !(online && server)) return null;

    return (
        <div className="library-scan">
            {!serverOnly && local && <ScanBars label="Scanning this device" progress={local} />}
            {online && server && <ScanBars label="Scanning the server" progress={server} />}
        </div>
    );
}
