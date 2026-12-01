import { Fragment, memo, useEffect } from "react";
import type { PlaybackSource, Track } from "@music/shared-types";
import type { InlineMeta } from "../../pages/player/idle-classes";
import { MarqueeText } from "../marquee/MarqueeText";
import { getNowPlayingMenuItems } from "../../track-actions";
import { ContextMenu, useMenuAnchor } from "../context-menu/ContextMenu";
import { CoverArt } from "../cover-art/CoverArt";

interface NowPlayingProps {
    track: Track | null;
    source: PlaybackSource | null;
    /** Index of the current main-queue track, or -1 when none. */
    currentIndex: number;
    trackCount: number;
    isPlayingFromPriority: boolean;
    /**
     * Shows the title, artist and "playing from" joined on one line (used by
     * idle mode when the cover is hidden). Null or absent for the stacked layout.
     */
    inlineMeta?: InlineMeta | null;
    /** The cover fills the card (the square idle card inside the radial visualizer). */
    square?: boolean;
}

interface LinePart {
    kind: "title" | "artist" | "source";
    text: string;
}

const LINE_SEPARATOR = " - ";

function inlineParts(props: NowPlayingProps, show: InlineMeta): LinePart[] {
    const parts: LinePart[] = [];

    if (show.title) parts.push({ kind: "title", text: props.track?.title ?? "Nothing playing" });
    if (show.artist) parts.push({ kind: "artist", text: props.track?.artist ?? "Unknown Artist" });
    if (show.source) parts.push({ kind: "source", text: describePosition(props) });

    return parts;
}

/** The track info on a single line, centered, scrolling when it's too long. */
function InlineLine({ parts }: { parts: LinePart[] }) {
    return (
        <MarqueeText
            className="now-playing__line"
            label={parts.map(part => part.text).join(LINE_SEPARATOR)}
        >
            {parts.map((part, i) => (
                <Fragment key={part.kind}>
                    {i > 0 && <span className="now-playing__line-sep">{LINE_SEPARATOR}</span>}
                    <span className={`now-playing__line-${part.kind}`}>{part.text}</span>
                </Fragment>
            ))}
        </MarqueeText>
    );
}

function describePosition({
    track,
    source,
    currentIndex,
    trackCount,
    isPlayingFromPriority,
}: NowPlayingProps) {
    if (isPlayingFromPriority) return "Playing from queue";
    if (!track) return trackCount > 0 ? `${trackCount} tracks in queue` : "Queue is empty";

    const position = `${currentIndex + 1} of ${trackCount}`;

    return source ? `Playing from ${source.name} · ${position}` : `${position} tracks`;
}

/**
 * The track info at the top of the Player page's "Now Playing" card: cover
 * art, title, artist and where it's playing from.
 */
export const NowPlaying = memo(function NowPlaying(props: NowPlayingProps) {
    const { track, inlineMeta, square } = props;
    const title = track?.title ?? "Nothing playing";
    const artist = track?.artist ?? "Unknown Artist";
    const menu = useMenuAnchor();
    const { close } = menu;

    // The menu acts on the song that was right-clicked, not whatever follows.
    useEffect(() => close(), [track?.id, close]);

    return (
        <section className="now-playing">
            <div
                className="now-playing__track"
                onContextMenu={track ? menu.openAtCursor : undefined}
            >
                <div className="now-playing__artwork">
                    <CoverArt trackUri={track?.uri} fill={square} />
                </div>

                <div className="now-playing__metadata">
                    {inlineMeta ? (
                        <InlineLine parts={inlineParts(props, inlineMeta)} />
                    ) : (
                        <>
                            <div className="now-playing__title">{title}</div>
                            <div className="now-playing__artist">{artist}</div>
                            <div className="now-playing__count">{describePosition(props)}</div>
                        </>
                    )}
                </div>
            </div>

            {track && menu.anchor && (
                <ContextMenu
                    anchor={menu.anchor}
                    items={getNowPlayingMenuItems(track)}
                    onClose={menu.close}
                />
            )}
        </section>
    );
});
