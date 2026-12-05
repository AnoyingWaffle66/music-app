import type {
    IdleCardSettings,
    IdleVisualizerSettings,
    IdleVisualizerSize,
    VisualizerStyle,
} from "../../settings";

/** Which parts appear in the one-line track info (used when the cover is hidden). */
export interface InlineMeta {
    title: boolean;
    artist: boolean;
    source: boolean;
}

/**
 * Where the idle visualizer sits: a band along the bottom with the card above
 * it, a ring with the card inside it, or the whole page with no card.
 */
export type VisualizerLayout = "band" | "ring" | "full";

export interface IdleVisualizer {
    style: VisualizerStyle;
    size: IdleVisualizerSize;
    layout: VisualizerLayout;
}

export interface IdleClasses {
    /** Appended to `.player-page`. */
    page: string;
    /** Appended to the "Now Playing" card (`.player`). */
    card: string;
    cardHidden: boolean;
    /** Set when the track info collapses to one line; null for the usual stacked layout. */
    inlineMeta: InlineMeta | null;
    /** The card is a square of cover art inside the radial visualizer's ring. */
    square: boolean;
    /** The card bounces around the page (see use-bouncing-card.ts). */
    bounce: boolean;
    /** The visualizer to show, or null for none. */
    visualizer: IdleVisualizer | null;
}

export function visualizerLayout(style: VisualizerStyle, size: IdleVisualizerSize): VisualizerLayout {
    if (size === "large") return "full";
    return style === "radial" ? "ring" : "band";
}

/**
 * Modifier classes for the Player page and its "Now Playing" card while idle.
 * Shared with the idle preview on the Settings page so both always match.
 */
export function idleClasses(
    idle: boolean,
    card: IdleCardSettings,
    idleVisualizer: IdleVisualizerSettings,
    visualizerStyle: VisualizerStyle
): IdleClasses {
    if (!idle) {
        return { page: "", card: "", cardHidden: false, inlineMeta: null, square: false, bounce: false, visualizer: null };
    }

    const visualizer: IdleVisualizer | null = idleVisualizer.enabled
        ? {
              style: visualizerStyle,
              size: idleVisualizer.size,
              layout: visualizerLayout(visualizerStyle, idleVisualizer.size),
          }
        : null;

    // Inside the radial ring the card is a square of cover art and track info,
    // with no controls or progress bar. Beside the other styles it's the usual
    // card; a large visualizer leaves no room for it.
    const square = visualizer?.layout === "ring";
    const hideControls = card.hideControls || square;
    const hideProgress = card.hideProgress || square;

    const noTrack = card.hideCover && card.hideTitle && card.hideArtist && card.hideSource;
    // With every part hidden the card would be an empty frame, so hide it.
    const cardHidden =
        card.hideCard ||
        visualizer?.layout === "full" ||
        (noTrack && hideControls && hideProgress);

    // The square card stacks its text instead of using the one-line layout.
    const inlineMeta: InlineMeta | null =
        card.hideCover && !noTrack && !square
            ? { title: !card.hideTitle, artist: !card.hideArtist, source: !card.hideSource }
            : null;

    // The ring keeps its card centered, and a hidden card has nothing to move.
    const bounce = card.bounce && !cardHidden && !square;

    const page = [
        "player-page--idle",
        // While bouncing the card starts from the center and moves from there.
        bounce ? "player-page--bounce" : `player-page--pos-${card.position}`,
        cardHidden && "player-page--card-hidden",
        // A visualizer keeps the background blurred and dimmed so it stands out.
        !visualizer && card.unblurBackground && "player-page--unblur",
        !visualizer && card.undimBackground && "player-page--undim",
        visualizer && `player-page--viz-${visualizer.layout}`,
    ];

    const cardClasses = [
        square && "player--square",
        card.hideCover && "player--no-cover",
        card.hideTitle && "player--no-title",
        card.hideArtist && "player--no-artist",
        card.hideSource && "player--no-source",
        noTrack && "player--no-track",
        inlineMeta && "player--inline-meta",
        hideControls && "player--no-controls",
        hideProgress && "player--no-progress",
    ];

    return {
        page: " " + page.filter(Boolean).join(" "),
        card: " " + cardClasses.filter(Boolean).join(" "),
        cardHidden,
        inlineMeta,
        square,
        bounce,
        visualizer,
    };
}
