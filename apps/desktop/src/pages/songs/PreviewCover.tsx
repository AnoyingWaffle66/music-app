import { useEffect } from "react";
import type { OnlineTrack } from "@music/shared-types";
import { CoverArt } from "../../components/cover-art/CoverArt";
import { PauseFilledIcon, PlayFilledIcon } from "../../components/icons/icons";
import { ProgressRing } from "../../components/progress-ring/ProgressRing";
import { stopPreview, togglePreview, usePreviewStore } from "../../online/preview-player";
import { usePlayback } from "../../playback-context";
import "./PreviewCover.css";

interface PreviewCoverProps {
    track: OnlineTrack;
    size: number;
    className?: string;
}

/**
 * A result's cover art. When the result has a 30-second preview, the cover
 * is also a play/stop button for it, with the preview's progress around the
 * icon while it plays.
 */
export function PreviewCover({ track, size, className = "" }: PreviewCoverProps) {
    const { controller } = usePlayback();
    const active = usePreviewStore(state => state.playingId === track.recordingId);
    const loading = usePreviewStore(state => state.playingId === track.recordingId && state.loading);
    const progress = usePreviewStore(state => (state.playingId === track.recordingId ? state.progress : 0));

    const art = <CoverArt src={track.coverUrl} width={size} height={size} className={className} alt="" />;

    if (!track.previewUrl) return art;

    const label = active ? `Stop preview of ${track.title}` : `Preview ${track.title}`;

    return (
        <button
            type="button"
            className={["preview-cover", active ? "preview-cover--active" : ""].join(" ")}
            style={{ width: size, height: size }}
            aria-label={label}
            title={active ? "Stop preview" : "Play 30-second preview"}
            onClick={event => {
                event.stopPropagation();
                togglePreview(track, controller);
            }}
            onDoubleClick={event => event.stopPropagation()}
        >
            {art}
            <span className="preview-cover__overlay" aria-hidden="true">
                {loading ? (
                    <span className="spinner" />
                ) : active ? (
                    <span className="preview-cover__ring">
                        <ProgressRing value={progress} />
                        <PauseFilledIcon className="preview-cover__icon preview-cover__icon--small" />
                    </span>
                ) : (
                    <PlayFilledIcon className="preview-cover__icon" />
                )}
            </span>
        </button>
    );
}

/** Stops any preview when the component using previews goes away. */
export function useStopPreviewOnUnmount(): void {
    useEffect(() => () => stopPreview(), []);
}
