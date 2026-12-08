import { memo, useEffect, useMemo, useState } from "react";
import type { OnlineSource, OnlineTrack, Track } from "@music/shared-types";
import { IconButton } from "../../components/icon-button/IconButton";
import { CloseIcon, DownloadIcon, PauseIcon, PlayIcon } from "../../components/icons/icons";
import { formatDuration } from "../../format";
import { describeOnlineError } from "../../online/online-api";
import { useDownloadStore, type DownloadJob } from "../../online/download-store";
import { findInLibrary } from "../../online/library-match";
import type { OnlineSearch } from "../../online/use-online-search";
import { usePlayback } from "../../playback-context";
import { SEARCH_SOURCE } from "../../playback-sources";
import { useLibraryStore } from "../../stores/library-store";
import { useServerSession } from "../../server/server-session";
import { PlaybackState } from "../../enums/PlaybackState";
import { usePlaybackSelector } from "../../use-playback";
import type { PlaybackSnapshot } from "../../playback-controller";
import { ProgressRing } from "../../components/progress-ring/ProgressRing";
import { PreviewCover, useStopPreviewOnUnmount } from "./PreviewCover";
import { OnlineSourceToggle } from "./OnlineSourceToggle";
import { SourcePicker } from "./SourcePicker";
import "./OnlineResults.css";

const PAGE_SIZE = 10;

const selectPlaying = (snapshot: PlaybackSnapshot) => ({
    state: snapshot.state,
    queueVersion: snapshot.queueVersion,
});

interface OnlineResultsProps {
    search: OnlineSearch;
    /** The source the user picked; null: Deezer, falling back to MusicBrainz. */
    source: OnlineSource | null;
    onSourceChange: (source: OnlineSource) => void;
}

/** Online search results (Deezer or MusicBrainz) with per-row download state and previews. */
export function OnlineResults({ search, source, onSourceChange }: OnlineResultsProps) {
    const { controller, actions } = usePlayback();
    const { state } = usePlaybackSelector(controller, selectPlaying);
    const currentTrackId = controller.queue.getCurrentTrack()?.id;
    const isPlaying = state === PlaybackState.PLAYING;

    const tracks = useLibraryStore(store => store.tracks);
    const musicFolder = useLibraryStore(store => store.musicFolder);
    const hasServerLibrary = useLibraryStore(store => store.source === "server");
    const connected = useServerSession(state => state.status.kind === "online");
    // Connected: into the server's library; offline: the music folder.
    const fromServer = hasServerLibrary && connected;
    const jobs = useDownloadStore(store => store.jobs);
    const startDownload = useDownloadStore(store => store.start);
    const cancelDownload = useDownloadStore(store => store.cancel);

    const [visible, setVisible] = useState(PAGE_SIZE);
    useStopPreviewOnUnmount();
    const [choosing, setChoosing] = useState<OnlineTrack | null>(null);
    const choosingJob = choosing ? jobs[choosing.recordingId] : undefined;

    // New results start from the top of the list again.
    useEffect(() => setVisible(PAGE_SIZE), [search.results]);

    const matches = useMemo(
        () => new Map(search.results.map(result => [result.recordingId, findInLibrary(result, tracks)])),
        [search.results, tracks]
    );

    const play = (track: Track) => {
        if (track.id === currentTrackId) actions.player.togglePlayback();
        else actions.library.playTracks(SEARCH_SOURCE, [track], 0);
    };

    const shown = search.results.slice(0, visible);

    const resultsSource = search.results[0]?.source ?? null;
    const fromMusicBrainz = resultsSource === "musicbrainz";

    let status: string;
    if (search.pending) status = "Searching…";
    else if (search.results.length === 0) status = search.error ? "" : "No matches online.";
    else if (fromMusicBrainz && source === null) status = `${search.results.length} results (Deezer had none or is unavailable)`;
    else if (fromMusicBrainz) status = `${search.results.length} results`;
    else status = `${search.results.length} results · click a cover to preview`;

    return (
        <div className="online-results">
            <div className="online-results__status" aria-live="polite">
                <OnlineSourceToggle value={source ?? resultsSource} onChange={onSourceChange} />
                {search.pending && <span className="spinner" aria-hidden="true" />}
                {status}
            </div>

            {!fromServer && !musicFolder ? (
                <p className="page__error">Choose a music folder to download songs into.</p>
            ) : (
                <p className="online-results__destination">
                    {fromServer
                        ? "Downloads go to the server's library."
                        : hasServerLibrary
                          ? `The server can't be reached: downloads go to this device's music folder (${musicFolder}) and sync up later.`
                          : `Downloads go to this device's music folder (${musicFolder}).`}
                </p>
            )}

            {search.error != null && (
                <p className="page__error online-results__error">
                    {describeOnlineError(search.error)}
                    <button className="button button--secondary" onClick={search.retry}>
                        Retry
                    </button>
                </p>
            )}

            <div className="online-results__list">
                {shown.map(result => {
                    const local = matches.get(result.recordingId) ?? null;

                    return (
                        <OnlineResultRow
                            key={result.recordingId}
                            result={result}
                            local={local}
                            job={jobs[result.recordingId] ?? null}
                            canDownload={musicFolder !== null || fromServer}
                            isPlaying={local !== null && local.id === currentTrackId && isPlaying}
                            onPlay={play}
                            onDownload={startDownload}
                            onCancel={cancelDownload}
                            onChooseSource={setChoosing}
                        />
                    );
                })}

                {choosing && choosingJob?.state === "needsChoice" && (
                    <SourcePicker
                        track={choosing}
                        candidates={choosingJob.candidates}
                        onClose={() => setChoosing(null)}
                        onPick={url => {
                            setChoosing(null);
                            void startDownload(choosing, url);
                        }}
                    />
                )}

                {visible < search.results.length && (
                    <button
                        className="button button--secondary online-results__more"
                        onClick={() => setVisible(count => count + PAGE_SIZE)}
                    >
                        Show more
                    </button>
                )}
            </div>
        </div>
    );
}

interface OnlineResultRowProps {
    result: OnlineTrack;
    local: Track | null;
    job: DownloadJob | null;
    canDownload: boolean;
    isPlaying: boolean;
    onPlay: (track: Track) => void;
    onDownload: (track: OnlineTrack) => void;
    onCancel: (recordingId: string) => void;
    onChooseSource: (track: OnlineTrack) => void;
}

const JOB_LABELS: Record<Exclude<DownloadJob["state"], "downloading" | "failed" | "needsChoice">, string> = {
    queued: "Queued",
    preparing: "Setting up…",
    matching: "Finding…",
    tagging: "Finishing…",
};

const OnlineResultRow = memo(function OnlineResultRow({
    result,
    local,
    job,
    canDownload,
    isPlaying,
    onPlay,
    onDownload,
    onCancel,
    onChooseSource,
}: OnlineResultRowProps) {
    const year = result.release?.date?.slice(0, 4);
    const album = [result.release?.title, year].filter(Boolean).join(" · ");
    const failed = job?.state === "failed";

    return (
        <div
            className={["online-row", local ? "online-row--in-library" : ""].join(" ")}
            onDoubleClick={() => local && !isPlaying && onPlay(local)}
        >
            <PreviewCover track={result} size={40} className="online-row__art" />

            <span className="online-row__text">
                <span className="online-row__title">
                    <span className="online-row__name">{result.title}</span>
                    {result.disambiguation && (
                        <span className="online-row__tag" title={result.disambiguation}>
                            {result.disambiguation}
                        </span>
                    )}
                    {local && <span className="online-row__tag online-row__tag--library">In library</span>}
                </span>
                {failed ? (
                    <span className="online-row__error" title={job.error ?? undefined}>
                        {job.error}
                    </span>
                ) : job?.state === "needsChoice" ? (
                    <span className="online-row__notice">No confident match on YouTube — choose a source</span>
                ) : (
                    <span className="online-row__artist">{result.artistCredit}</span>
                )}
            </span>

            <span className="online-row__album" title={album}>
                {album}
            </span>

            <span className="online-row__duration">
                {result.lengthMs !== null ? formatDuration(result.lengthMs / 1000) : ""}
            </span>

            <span className="online-row__action" onDoubleClick={event => event.stopPropagation()}>
                <RowAction
                    result={result}
                    local={local}
                    job={job}
                    canDownload={canDownload}
                    isPlaying={isPlaying}
                    onPlay={onPlay}
                    onDownload={onDownload}
                    onCancel={onCancel}
                    onChooseSource={onChooseSource}
                />
            </span>
        </div>
    );
});

function RowAction({
    result,
    local,
    job,
    canDownload,
    isPlaying,
    onPlay,
    onDownload,
    onCancel,
    onChooseSource,
}: OnlineResultRowProps) {
    if (local) {
        return (
            <IconButton label={isPlaying ? "Pause" : "Play"} onClick={() => onPlay(local)}>
                {isPlaying ? <PauseIcon /> : <PlayIcon />}
            </IconButton>
        );
    }

    if (job?.state === "needsChoice") {
        return (
            <>
                <IconButton label="Dismiss" onClick={() => onCancel(result.recordingId)}>
                    <CloseIcon />
                </IconButton>
                <button className="button button--secondary online-row__choose" onClick={() => onChooseSource(result)}>
                    Choose…
                </button>
            </>
        );
    }

    if (!job || job.state === "failed") {
        const label = !canDownload
            ? "Choose a music folder first"
            : job
              ? `Retry download of ${result.title}`
              : `Download ${result.title}`;

        return (
            <>
                {job && (
                    <IconButton label="Dismiss" onClick={() => onCancel(result.recordingId)}>
                        <CloseIcon />
                    </IconButton>
                )}
                <IconButton label={label} onClick={() => onDownload(result)} disabled={!canDownload}>
                    <DownloadIcon />
                </IconButton>
            </>
        );
    }

    const progress = job.state === "downloading" ? job.progress : null;
    const label = job.state === "downloading" ? (progress !== null ? `${Math.round(progress * 100)}%` : "Downloading…") : JOB_LABELS[job.state];

    return (
        <>
            <span className="online-row__progress">
                {progress !== null ? <ProgressRing value={progress} /> : <span className="spinner" aria-hidden="true" />}
                <span>{label}</span>
            </span>
            <IconButton label={`Cancel download of ${result.title}`} onClick={() => onCancel(result.recordingId)}>
                <CloseIcon />
            </IconButton>
        </>
    );
}
