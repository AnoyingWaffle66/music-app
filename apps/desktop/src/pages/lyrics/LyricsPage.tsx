import type { ReactNode } from "react";
import type { Track } from "@music/shared-types";
import { CoverArt, useTrackArtwork } from "../../components/cover-art/CoverArt";
import type { PlaybackSnapshot } from "../../playback-controller";
import { usePlayback } from "../../playback-context";
import { usePlaybackSelector } from "../../use-playback";
import { parseLrc } from "../../lyrics/lrc";
import { errorMessage, useLyrics } from "../../lyrics/use-lyrics";
import { isServerTrack } from "../../stores/library-store";
import { LyricsLines } from "./LyricsLines";
import "./lyrics.css";

// Re-render when the song may have changed, not on position ticks.
const selectQueue = (snapshot: PlaybackSnapshot) => ({ queueVersion: snapshot.queueVersion });

/** The playing song's lyrics over its blurred cover, following along when synced. */
export function LyricsPage() {
    const { controller } = usePlayback();
    usePlaybackSelector(controller, selectQueue);

    const track = controller.queue.getCurrentTrack();
    const backdropSrc = useTrackArtwork(track?.uri);

    return (
        <div className="lyrics-page">
            {backdropSrc && (
                <div
                    key={backdropSrc}
                    className="player-page__backdrop"
                    style={{ backgroundImage: `url("${backdropSrc}")` }}
                    aria-hidden="true"
                />
            )}

            {track ? (
                <>
                    <header className="lyrics-page__header">
                        <CoverArt trackUri={track.uri} width={56} height={56} />
                        <div className="lyrics-page__meta">
                            <h1 className="lyrics-page__title">{track.title}</h1>
                            <span className="lyrics-page__artist">{track.artist ?? "Unknown Artist"}</span>
                        </div>
                    </header>

                    {/* Keyed so scrolling and state start over with each song. */}
                    <TrackLyrics key={`${track.id}:${track.uri}`} track={track} />
                </>
            ) : (
                <Message>Play a song to see its lyrics.</Message>
            )}
        </div>
    );
}

function TrackLyrics({ track }: { track: Track }) {
    const { controller } = usePlayback();
    const { lyrics, loading, error, retry, searching, searchAgain } = useLyrics(track);

    const searchButton = (
        <button className="button button--secondary" onClick={() => void searchAgain()} disabled={searching}>
            {searching ? "Searching…" : "Search again"}
        </button>
    );

    if (loading) return <Message>Looking for lyrics…</Message>;

    if (error && !lyrics) {
        return (
            <Message action={<button className="button button--secondary" onClick={retry}>Try again</button>}>
                {errorMessage(error)}
            </Message>
        );
    }

    if (!lyrics) return null;

    const searchProblem = error && <p className="lyrics-page__problem">{errorMessage(error)}</p>;

    if (lyrics.status === "instrumental") {
        return (
            <Message action={searchButton}>
                Instrumental: this song has no lyrics.
                {searchProblem}
            </Message>
        );
    }

    if (lyrics.status === "none" || !lyrics.lrc) {
        return (
            <Message action={searchButton}>
                No lyrics found for this song.
                <span className="lyrics-page__hint">{ownFileHint(track)}</span>
                {searchProblem}
            </Message>
        );
    }

    const parsed = parseLrc(lyrics.lrc);

    if (parsed.synced) return <LyricsLines controller={controller} lines={parsed.lines} />;

    return (
        <div className="lyrics__scroller">
            <p className="lyrics-page__note">These lyrics aren't synced to the song.</p>
            <div className="lyrics__lines lyrics__lines--plain" aria-label="Lyrics">
                {parsed.lines.map((line, index) => (
                    <p key={index} className="lyrics__plain-line">
                        {line || " "}
                    </p>
                ))}
            </div>
        </div>
    );
}

/** How to add lyrics by hand: an `.lrc` named like the song, beside it. */
function ownFileHint(track: Track): string {
    if (isServerTrack(track)) {
        return "To use your own, put an .lrc file with the song's name next to it in the server's library.";
    }

    const fileName = track.uri.split(/[\\/]/).pop() ?? "";
    const stem = fileName.includes(".") ? fileName.slice(0, fileName.lastIndexOf(".")) : fileName;
    return `To use your own, put "${stem}.lrc" next to the song's file.`;
}

function Message({ children, action }: { children: ReactNode; action?: ReactNode }) {
    return (
        <div className="lyrics-page__message">
            <p>{children}</p>
            {action}
        </div>
    );
}
