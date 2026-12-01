import type { Playlist } from "@music/shared-types";
import { useLibraryStore } from "../../stores/library-store";
import { CoverArt } from "../cover-art/CoverArt";
import { HeartFilledIcon } from "../icons/icons";
import "./PlaylistCover.css";

/** The artwork of the playlist's first available track, or a placeholder. */
export function PlaylistCover({
    playlist,
    size,
    className,
}: {
    playlist: Playlist;
    size: number;
    className?: string;
}) {
    const byId = useLibraryStore(state => state.byId);
    const first = playlist.entries.find(entry => byId.has(entry.trackId));
    const uri = first ? byId.get(first.trackId)?.uri : undefined;

    return (
        <CoverArt
            trackUri={uri}
            width={size}
            height={size}
            className={className}
            alt={`${playlist.name} cover`}
        />
    );
}

/** The gradient heart tile used for Liked Songs. */
export function LikedSongsCover({ size, className }: { size: number; className?: string }) {
    return (
        <div
            className={`liked-cover ${className ?? ""}`.trim()}
            style={{ width: size, height: size }}
        >
            <HeartFilledIcon />
        </div>
    );
}
