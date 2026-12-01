import { memo, useEffect } from "react";
import type { PlaybackSource, Track } from "@music/shared-types";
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
    const { track } = props;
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
                    <CoverArt trackUri={track?.uri} />
                </div>

                <div className="now-playing__metadata">
                    <div className="now-playing__title">
                        {track?.title ?? "Nothing playing"}
                    </div>

                    <div className="now-playing__artist">
                        {track?.artist ?? "Unknown Artist"}
                    </div>

                    <div className="now-playing__count">
                        {describePosition(props)}
                    </div>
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
