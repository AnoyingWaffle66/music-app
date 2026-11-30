import { useState } from "react";
import type { OnlineTrack, VideoCandidate } from "@music/shared-types";
import { Modal } from "../../components/dialogs/Modal";
import { formatDuration } from "../../format";

interface SourcePickerProps {
    track: OnlineTrack;
    candidates: VideoCandidate[];
    onPick: (url: string) => void;
    onClose: () => void;
}

// Loose check for instant feedback; the backend validates for real.
const YOUTUBE_LINK = /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i;

/**
 * Shown when no YouTube video matched confidently: lists what was found,
 * best guess first, and accepts a pasted link.
 */
export function SourcePicker({ track, candidates, onPick, onClose }: SourcePickerProps) {
    const [link, setLink] = useState("");
    const trimmed = link.trim();
    const linkValid = YOUTUBE_LINK.test(trimmed);
    const expected = track.lengthMs !== null ? track.lengthMs / 1000 : null;

    return (
        <Modal title={`Choose a source for “${track.title}”`} onClose={onClose} className="modal--wide">
            <p className="modal__message source-picker__intro">
                {track.artistCredit}
                {expected !== null && ` · ${formatDuration(expected)}`}
                {track.disambiguation && ` · ${track.disambiguation}`}
                <br />
                No video matched confidently. Pick the right one, or paste a YouTube link.
            </p>

            {candidates.length > 0 ? (
                <ul className="source-picker" aria-label="YouTube videos">
                    {candidates.map(candidate => (
                        <li key={candidate.url}>
                            <button className="source-picker__item" onClick={() => onPick(candidate.url)}>
                                {candidate.thumbnailUrl ? (
                                    <img
                                        className="source-picker__thumb"
                                        src={candidate.thumbnailUrl}
                                        alt=""
                                        loading="lazy"
                                        width={96}
                                        height={54}
                                    />
                                ) : (
                                    <span className="source-picker__thumb" />
                                )}

                                <span className="source-picker__text">
                                    <span className="source-picker__title" title={candidate.title}>
                                        {candidate.title || "Untitled video"}
                                    </span>
                                    <span className="source-picker__meta">
                                        {[candidate.channel, candidate.duration !== null && formatDuration(candidate.duration)]
                                            .filter(Boolean)
                                            .join(" · ")}
                                    </span>
                                </span>

                                <DurationDiff expected={expected} actual={candidate.duration} />
                            </button>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="modal__message">YouTube returned no videos for this song.</p>
            )}

            <form
                className="source-picker__link"
                onSubmit={event => {
                    event.preventDefault();
                    if (linkValid) onPick(trimmed);
                }}
            >
                <input
                    className="text-input"
                    value={link}
                    placeholder="https://www.youtube.com/watch?v=…"
                    aria-label="YouTube link"
                    onChange={event => setLink(event.target.value)}
                />
                <button type="submit" className="button button--primary" disabled={!linkValid}>
                    Download
                </button>
            </form>

            <div className="modal__actions">
                <button className="button button--secondary" onClick={onClose}>
                    Cancel
                </button>
            </div>
        </Modal>
    );
}

/** How far the video's length is from MusicBrainz's, e.g. "+12s". */
function DurationDiff({ expected, actual }: { expected: number | null; actual: number | null }) {
    if (expected === null || actual === null) return <span className="source-picker__diff" />;

    const diff = Math.round(actual - expected);
    const size = Math.abs(diff);
    const tone = size <= 3 ? "good" : size <= 10 ? "warn" : "bad";
    const label = size === 0 ? "exact" : `${diff > 0 ? "+" : "−"}${formatDiff(size)}`;

    return (
        <span
            className={`source-picker__diff source-picker__diff--${tone}`}
            title="Difference from the length listed on MusicBrainz"
        >
            {label}
        </span>
    );
}

function formatDiff(seconds: number): string {
    return seconds < 60 ? `${seconds}s` : formatDuration(seconds);
}
