import type { IdleCardSettings } from "../../settings";

export interface IdleClasses {
    /** Appended to `.player-page`. */
    page: string;
    /** Appended to the "Now Playing" card (`.player`). */
    card: string;
    cardHidden: boolean;
}

/**
 * Modifier classes for the Player page and its "Now Playing" card while idle.
 * Shared with the idle preview on the Settings page so both always match.
 */
export function idleClasses(idle: boolean, card: IdleCardSettings): IdleClasses {
    if (!idle) return { page: "", card: "", cardHidden: false };

    const noTrack = card.hideCover && card.hideTitle && card.hideArtist && card.hideSource;
    // With every part hidden the card would be an empty frame, so hide it.
    const cardHidden = card.hideCard || (noTrack && card.hideControls && card.hideProgress);

    const page = [
        "player-page--idle",
        `player-page--pos-${card.position}`,
        cardHidden && "player-page--card-hidden",
        card.unblurBackground && "player-page--unblur",
        card.undimBackground && "player-page--undim",
    ];

    const cardClasses = [
        card.hideCover && "player--no-cover",
        card.hideTitle && "player--no-title",
        card.hideArtist && "player--no-artist",
        card.hideSource && "player--no-source",
        noTrack && "player--no-track",
        card.hideControls && "player--no-controls",
        card.hideProgress && "player--no-progress",
    ];

    return {
        page: " " + page.filter(Boolean).join(" "),
        card: " " + cardClasses.filter(Boolean).join(" "),
        cardHidden,
    };
}
