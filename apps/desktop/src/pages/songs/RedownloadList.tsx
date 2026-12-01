import { CoverArt } from "../../components/cover-art/CoverArt";
import { IconButton } from "../../components/icon-button/IconButton";
import { CloseIcon } from "../../components/icons/icons";
import { useLibraryStore } from "../../stores/library-store";
import { cancelRedownload, useRedownloadStore, type RedownloadJob } from "../../track-edit-actions";
import { ProgressRing } from "../../components/progress-ring/ProgressRing";
import "./OnlineResults.css";
import "../downloads/downloads.css";

const PHASE_LABELS: Record<RedownloadJob["phase"], string> = {
    preparing: "Preparing…",
    downloading: "Downloading…",
    replacing: "Replacing…",
};

/** Songs being re-downloaded, shown above the Songs list while any run. */
export function RedownloadList() {
    const jobs = useRedownloadStore(state => state.jobs);
    const byId = useLibraryStore(state => state.byId);
    const list = Object.values(jobs);

    if (list.length === 0) return null;

    return (
        <div className="downloads__list redownload-list" aria-label="Re-downloads">
            {list.map(job => {
                const track = byId.get(job.trackId);
                const progress = job.phase === "downloading" ? job.progress : null;

                return (
                    <div key={job.trackId} className="download-row">
                        <CoverArt trackUri={track?.uri} width={40} height={40} className="download-row__art" alt="" />
                        <span className="download-row__text">
                            <span className="download-row__title">{job.title}</span>
                            <span className="download-row__subtitle">Re-downloading from YouTube</span>
                        </span>
                        <span className="download-row__status">
                            {progress !== null ? <ProgressRing value={progress} /> : <span className="spinner" aria-hidden="true" />}
                            {progress !== null ? `${Math.round(progress * 100)}%` : PHASE_LABELS[job.phase]}
                        </span>
                        <span className="download-row__actions">
                            {track && job.phase !== "replacing" && (
                                <IconButton
                                    label={`Cancel re-download of ${job.title}`}
                                    onClick={() => cancelRedownload(track)}
                                >
                                    <CloseIcon />
                                </IconButton>
                            )}
                        </span>
                    </div>
                );
            })}
        </div>
    );
}
