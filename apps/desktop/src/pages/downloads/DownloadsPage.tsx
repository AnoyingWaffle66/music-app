import { useMemo, useState, type ReactNode } from "react";
import { create } from "zustand";
import type { OnlineTrack, Track } from "@music/shared-types";
import { CoverArt } from "../../components/cover-art/CoverArt";
import { IconButton } from "../../components/icon-button/IconButton";
import { CloseIcon } from "../../components/icons/icons";
import { pluralize } from "../../format";
import { setDownloadsPaused, useDownloadsPaused } from "../../online/download-pause";
import { onDownloadDone, useDownloadStore, type DownloadJob } from "../../online/download-store";
import {
    cancelAllImports,
    chooseImportMatch,
    clearFinishedImports,
    retryImportItem,
    skipImportItem,
    useImportStore,
    type ImportItem,
} from "../../spotify/import-store";
import { confirmDialog, notify } from "../../stores/ui-store";
import { ProgressRing } from "../../components/progress-ring/ProgressRing";
import { SourcePicker } from "../songs/SourcePicker";
import { MatchPicker } from "./MatchPicker";
import "../pages.css";
import "../songs/OnlineResults.css";
import "./downloads.css";

/* ---------- Finished this session ---------- */

interface FinishedDownload {
    recordingId: string;
    title: string;
    artist: string | null;
}

const useFinishedStore = create<{ finished: FinishedDownload[] }>(() => ({ finished: [] }));

onDownloadDone((recordingId: string, track: Track) => {
    useFinishedStore.setState(state => ({
        finished: [
            { recordingId, title: track.title, artist: track.artist ?? null },
            ...state.finished.filter(f => f.recordingId !== recordingId),
        ].slice(0, 200),
    }));
});

/* ---------- Page ---------- */

const JOB_LABELS: Record<string, string> = {
    queued: "Queued",
    preparing: "Setting up…",
    matching: "Finding on YouTube…",
    tagging: "Finishing…",
};

export function DownloadsPage() {
    const jobs = useDownloadStore(state => state.jobs);
    const startDownload = useDownloadStore(state => state.start);
    const cancelDownload = useDownloadStore(state => state.cancel);
    const items = useImportStore(state => state.items);
    const finished = useFinishedStore(state => state.finished);
    const paused = useDownloadsPaused();

    const [choosingSource, setChoosingSource] = useState<OnlineTrack | null>(null);
    const [matching, setMatching] = useState<ImportItem | null>(null);

    const groups = useMemo(() => {
        const allJobs = Object.entries(jobs);
        const allItems = Object.values(items);

        return {
            attentionJobs: allJobs.filter(([, job]) => job.state === "failed" || job.state === "needsChoice"),
            attentionItems: allItems.filter(item => item.status === "unmatched" || item.status === "cancelled"),
            active: allJobs.filter(([, job]) => job.state !== "failed" && job.state !== "needsChoice" && job.state !== "queued"),
            queuedJobs: allJobs.filter(([, job]) => job.state === "queued"),
            waitingItems: allItems.filter(item => item.status === "pending" || item.status === "matching"),
            doneItems: allItems.filter(item => item.status === "done").length,
        };
    }, [jobs, items]);

    const attentionCount = groups.attentionJobs.length + groups.attentionItems.length;
    const queuedCount = groups.queuedJobs.length + groups.waitingItems.length;
    const failedJobs = groups.attentionJobs.filter(([, job]) => job.state === "failed");
    const nothing = attentionCount + groups.active.length + queuedCount === 0;

    const cancelAll = async () => {
        const confirmed = await confirmDialog({
            title: "Cancel all downloads?",
            message: "Running and queued downloads stop, and songs still waiting from a Spotify import are removed from the queue.",
            confirmLabel: "Cancel all",
            destructive: true,
        });

        if (!confirmed) return;

        cancelAllImports();
        for (const recordingId of Object.keys(useDownloadStore.getState().jobs)) cancelDownload(recordingId);
    };

    const choosingJob = choosingSource ? jobs[choosingSource.recordingId] : undefined;

    return (
        <div className="page page--scroll">
            <header className="page__header">
                <div>
                    <h1 className="page__title">Downloads</h1>
                    <p className="page__subtitle">
                        {nothing
                            ? paused
                                ? "Paused"
                                : "Nothing downloading"
                            : [
                                  paused && "Paused",
                                  groups.active.length > 0 && `${groups.active.length} in progress`,
                                  queuedCount > 0 && `${queuedCount} waiting`,
                                  attentionCount > 0 && `${attentionCount} need attention`,
                              ]
                                  .filter(Boolean)
                                  .join(" · ")}
                    </p>
                </div>

                <div className="page__header-actions">
                    {(paused || queuedCount + groups.active.length > 0) && (
                        <button
                            className="button button--secondary"
                            title={paused ? undefined : "Songs already downloading finish; nothing new starts"}
                            onClick={() =>
                                void setDownloadsPaused(!paused).catch(error =>
                                    notify(`Couldn't ${paused ? "resume" : "pause"} downloads: ${String(error)}`),
                                )
                            }
                        >
                            {paused ? "Resume" : "Pause"}
                        </button>
                    )}
                    {(failedJobs.length > 0 || groups.attentionItems.some(i => i.status === "cancelled")) && (
                        <button
                            className="button button--secondary"
                            onClick={() => {
                                for (const [, job] of failedJobs) void startDownload(job.track);
                                for (const item of groups.attentionItems) {
                                    if (item.status === "cancelled") retryImportItem(item.spotify.spotifyId);
                                }
                            }}
                        >
                            Retry failed
                        </button>
                    )}
                    {!nothing && (
                        <button className="button button--secondary" onClick={() => void cancelAll()}>
                            Cancel all
                        </button>
                    )}
                </div>
            </header>

            {nothing && finished.length === 0 && (
                <p className="downloads__empty">
                    Downloads from online search and Spotify imports show up here.
                </p>
            )}

            {attentionCount > 0 && (
                <Section title="Needs attention" count={attentionCount}>
                    {groups.attentionJobs.map(([recordingId, job]) => (
                        <JobRow
                            key={recordingId}
                            job={job}
                            onCancel={() => cancelDownload(recordingId)}
                            onRetry={() => void startDownload(job.track)}
                            onChoose={() => setChoosingSource(job.track)}
                        />
                    ))}
                    {groups.attentionItems.map(item => (
                        <ImportRow
                            key={item.spotify.spotifyId}
                            item={item}
                            onFindMatch={() => setMatching(item)}
                        />
                    ))}
                </Section>
            )}

            {groups.active.length > 0 && (
                <Section title="In progress" count={groups.active.length}>
                    {groups.active.map(([recordingId, job]) => (
                        <JobRow key={recordingId} job={job} onCancel={() => cancelDownload(recordingId)} />
                    ))}
                </Section>
            )}

            {queuedCount > 0 && (
                <Section title="Waiting" count={queuedCount}>
                    {groups.queuedJobs.map(([recordingId, job]) => (
                        <JobRow key={recordingId} job={job} paused={paused} onCancel={() => cancelDownload(recordingId)} />
                    ))}
                    <WaitingItems items={groups.waitingItems} paused={paused} />
                </Section>
            )}

            {finished.length > 0 && (
                <Section
                    title="Finished"
                    count={finished.length}
                    action={
                        <button
                            className="button button--secondary downloads__small-button"
                            onClick={() => {
                                useFinishedStore.setState({ finished: [] });
                                clearFinishedImports();
                            }}
                        >
                            Clear
                        </button>
                    }
                >
                    {finished.map(entry => (
                        <div key={entry.recordingId} className="download-row download-row--done">
                            <span className="download-row__text">
                                <span className="download-row__title">{entry.title}</span>
                                <span className="download-row__subtitle">{entry.artist}</span>
                            </span>
                            <span className="download-row__status">Done</span>
                        </div>
                    ))}
                </Section>
            )}

            {groups.doneItems > 0 && finished.length === 0 && (
                <p className="downloads__empty">
                    {pluralize(groups.doneItems, "imported song")} finished.
                </p>
            )}

            {choosingSource && choosingJob?.state === "needsChoice" && (
                <SourcePicker
                    track={choosingSource}
                    candidates={choosingJob.candidates}
                    onClose={() => setChoosingSource(null)}
                    onPick={url => {
                        const track = choosingSource;
                        setChoosingSource(null);
                        void startDownload(track, url);
                    }}
                />
            )}

            {matching && (
                <MatchPicker
                    item={matching}
                    onClose={() => setMatching(null)}
                    onPick={online => {
                        chooseImportMatch(matching.spotify.spotifyId, online);
                        setMatching(null);
                    }}
                />
            )}
        </div>
    );
}

function Section({
    title,
    count,
    action,
    children,
}: {
    title: string;
    count: number;
    action?: ReactNode;
    children: ReactNode;
}) {
    return (
        <section className="downloads__section">
            <div className="downloads__heading">
                <h2>
                    {title} <span className="downloads__count">{count}</span>
                </h2>
                {action}
            </div>
            <div className="downloads__list">{children}</div>
        </section>
    );
}

interface JobRowProps {
    job: DownloadJob;
    /** Queued rows say "Paused". */
    paused?: boolean;
    onCancel: () => void;
    onRetry?: () => void;
    onChoose?: () => void;
}

function JobRow({ job, paused, onCancel, onRetry, onChoose }: JobRowProps) {
    const { track } = job;

    let subtitle: ReactNode = track.artistCredit;
    let status: ReactNode;
    let actions: ReactNode;

    if (job.state === "needsChoice") {
        subtitle = <span className="download-row__notice">No confident match on YouTube. Choose a source.</span>;
        actions = (
            <>
                <button className="button button--secondary downloads__small-button" onClick={onChoose}>
                    Choose…
                </button>
                <IconButton label="Dismiss" onClick={onCancel}>
                    <CloseIcon />
                </IconButton>
            </>
        );
    } else if (job.state === "failed") {
        subtitle = (
            <span className="download-row__error" title={job.error ?? undefined}>
                {job.error}
            </span>
        );
        actions = (
            <>
                <button className="button button--secondary downloads__small-button" onClick={onRetry}>
                    Retry
                </button>
                <IconButton label="Dismiss" onClick={onCancel}>
                    <CloseIcon />
                </IconButton>
            </>
        );
    } else {
        const progress = job.state === "downloading" ? job.progress : null;
        const label =
            job.state === "downloading"
                ? progress !== null
                    ? `${Math.round(progress * 100)}%`
                    : "Downloading…"
                : job.state === "queued" && paused
                  ? "Paused"
                  : JOB_LABELS[job.state];

        status = (
            <span className="download-row__status">
                {progress !== null ? <ProgressRing value={progress} /> : job.state !== "queued" && <span className="spinner" aria-hidden="true" />}
                {label}
            </span>
        );
        actions = (
            <IconButton label={`Cancel download of ${track.title}`} onClick={onCancel}>
                <CloseIcon />
            </IconButton>
        );
    }

    return (
        <div className="download-row">
            <CoverArt src={track.coverUrl} width={40} height={40} className="download-row__art" alt="" />
            <span className="download-row__text">
                <span className="download-row__title">{track.title}</span>
                <span className="download-row__subtitle">{subtitle}</span>
            </span>
            {status}
            <span className="download-row__actions">{actions}</span>
        </div>
    );
}

function ImportRow({ item, onFindMatch }: { item: ImportItem; onFindMatch: () => void }) {
    const id = item.spotify.spotifyId;
    const cancelled = item.status === "cancelled";

    return (
        <div className="download-row">
            <span className="download-row__badge" title="From Spotify import">
                Spotify
            </span>
            <span className="download-row__text">
                <span className="download-row__title">{item.spotify.title}</span>
                <span className="download-row__subtitle">
                    {item.spotify.artists.join(", ")}
                    {item.error && <span className="download-row__error"> · {item.error}</span>}
                </span>
            </span>
            <span className="download-row__actions">
                {cancelled && item.online && (
                    <button className="button button--secondary downloads__small-button" onClick={() => retryImportItem(id)}>
                        Retry
                    </button>
                )}
                <button className="button button--secondary downloads__small-button" onClick={onFindMatch}>
                    {cancelled ? "Pick another…" : "Find match…"}
                </button>
                <IconButton label="Skip this song" onClick={() => skipImportItem(id)}>
                    <CloseIcon />
                </IconButton>
            </span>
        </div>
    );
}

/** Import songs waiting to be matched online. Can be thousands, so only the first few are listed. */
function WaitingItems({ items, paused }: { items: ImportItem[]; paused: boolean }) {
    const SHOWN = 50;

    return (
        <>
            {items.slice(0, SHOWN).map(item => (
                <div key={item.spotify.spotifyId} className="download-row">
                    <span className="download-row__badge">Spotify</span>
                    <span className="download-row__text">
                        <span className="download-row__title">{item.spotify.title}</span>
                        <span className="download-row__subtitle">{item.spotify.artists.join(", ")}</span>
                    </span>
                    <span className="download-row__status">
                        {item.status === "matching" ? (
                            <>
                                <span className="spinner" aria-hidden="true" />
                                Matching…
                            </>
                        ) : paused ? (
                            "Paused"
                        ) : item.online ? (
                            "Waiting to download"
                        ) : (
                            "Waiting to match"
                        )}
                    </span>
                    <span className="download-row__actions">
                        <IconButton label="Skip this song" onClick={() => skipImportItem(item.spotify.spotifyId)}>
                            <CloseIcon />
                        </IconButton>
                    </span>
                </div>
            ))}
            {items.length > SHOWN && (
                <p className="downloads__more">and {items.length - SHOWN} more…</p>
            )}
        </>
    );
}
