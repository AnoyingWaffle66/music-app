import { memo } from "react";
import { toggleLiked, useIsLiked } from "../../stores/collections-store";
import { HeartFilledIcon, HeartIcon } from "../icons/icons";
import "./LikeButton.css";

interface LikeButtonProps {
    trackId: string | undefined;
    className?: string;
}

/** Heart toggle. Renders a disabled heart when there is no track. */
export const LikeButton = memo(function LikeButton({ trackId, className }: LikeButtonProps) {
    const liked = useIsLiked(trackId);
    const label = liked ? "Remove from Liked Songs" : "Save to Liked Songs";

    return (
        <button
            className={["like-button", liked ? "like-button--liked" : "", className]
                .filter(Boolean)
                .join(" ")}
            onClick={() => trackId && void toggleLiked(trackId)}
            disabled={!trackId}
            title={label}
            aria-label={label}
            aria-pressed={liked}
        >
            {liked ? <HeartFilledIcon /> : <HeartIcon />}
        </button>
    );
});
