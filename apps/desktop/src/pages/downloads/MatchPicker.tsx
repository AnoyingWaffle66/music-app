import { useState } from "react";
import type { OnlineSource, OnlineTrack } from "@music/shared-types";
import { Modal } from "../../components/dialogs/Modal";
import { formatDuration } from "../../format";
import { describeOnlineError } from "../../online/online-api";
import { useOnlineSearch } from "../../online/use-online-search";
import { coreTitle, type ImportItem } from "../../spotify/import-store";
import { OnlineSourceToggle } from "../songs/OnlineSourceToggle";
import { PreviewCover, useStopPreviewOnUnmount } from "../songs/PreviewCover";

interface MatchPickerProps {
    item: ImportItem;
    onPick: (online: OnlineTrack) => void;
    onClose: () => void;
}

/**
 * For a Spotify song that couldn't be matched automatically: searches online
 * (editable query) and lets the user pick the right recording, previewing
 * results first where a preview exists.
 */
export function MatchPicker({ item, onPick, onClose }: MatchPickerProps) {
    const { spotify } = item;
    const [query, setQuery] = useState(() => `${spotify.artists[0] ?? ""} ${coreTitle(spotify.title)}`.trim());
    const [source, setSource] = useState<OnlineSource | null>(null);
    const search = useOnlineSearch(query, source);
    const expected = spotify.durationMs / 1000;
    useStopPreviewOnUnmount();

    return (
        <Modal title={`Find “${spotify.title}”`} onClose={onClose} className="modal--wide">
            <p className="modal__message source-picker__intro">
                {spotify.artists.join(", ")}
                {spotify.album && ` · ${spotify.album}`}
                {spotify.durationMs > 0 && ` · ${formatDuration(expected)}`}
                <br />
                Pick the matching song. It's then downloaded and added to your imported playlists.
            </p>

            <input
                className="text-input"
                value={query}
                onChange={event => setQuery(event.target.value)}
                placeholder="Search songs"
                aria-label="Search songs"
            />

            <div className="match-picker__status" aria-live="polite">
                <OnlineSourceToggle value={source ?? search.results[0]?.source ?? null} onChange={setSource} />
                {search.pending && <span className="spinner" aria-hidden="true" />}
                {search.error != null
                    ? describeOnlineError(search.error)
                    : !search.pending && search.active && search.results.length === 0
                      ? "No matches. Try fewer words."
                      : null}
            </div>

            <ul className="source-picker" aria-label="Search results">
                {search.results.slice(0, 25).map(result => {
                    const length = result.lengthMs !== null ? result.lengthMs / 1000 : null;
                    const diff = length !== null && spotify.durationMs > 0 ? Math.round(length - expected) : null;
                    const tone = diff === null ? "" : Math.abs(diff) <= 3 ? "good" : Math.abs(diff) <= 10 ? "warn" : "bad";

                    return (
                        <li key={result.recordingId} className="match-picker__row">
                            <PreviewCover track={result} size={48} className="match-picker__art" />
                            <button className="source-picker__item" onClick={() => onPick(result)}>
                                <span className="source-picker__text">
                                    <span className="source-picker__title" title={result.title}>
                                        {result.title}
                                        {result.disambiguation && ` (${result.disambiguation})`}
                                    </span>
                                    <span className="source-picker__meta">
                                        {[result.artistCredit, result.release?.title, length !== null && formatDuration(length)]
                                            .filter(Boolean)
                                            .join(" · ")}
                                    </span>
                                </span>
                                <span
                                    className={`source-picker__diff ${tone ? `source-picker__diff--${tone}` : ""}`}
                                    title="Difference from the length on Spotify"
                                >
                                    {diff === null ? "" : diff === 0 ? "exact" : `${diff > 0 ? "+" : "−"}${Math.abs(diff)}s`}
                                </span>
                            </button>
                        </li>
                    );
                })}
            </ul>

            <div className="modal__actions">
                <button className="button button--secondary" onClick={onClose}>
                    Cancel
                </button>
            </div>
        </Modal>
    );
}
