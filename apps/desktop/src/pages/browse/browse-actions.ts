import type { PlaybackSource, Track } from "@music/shared-types";
import type { ContextMenuItem } from "../../components/context-menu/ContextMenu";
import type { LibraryActions } from "../../use-player-actions";

/** Albums and artists play under their own name ("Playing from …"), as on the phone. */
export function namedSource(name: string): PlaybackSource {
    return { kind: "search", name };
}

/** Menu for an album or artist card or page header. */
export function playMenuItems(
    name: string,
    tracks: Track[],
    actions: Pick<LibraryActions, "playTracks" | "playShuffled" | "addToQueue">
): ContextMenuItem[] {
    const source = namedSource(name);
    const empty = tracks.length === 0;

    return [
        { label: "Play", onSelect: () => actions.playTracks(source, tracks, 0), disabled: empty },
        { label: "Shuffle", onSelect: () => actions.playShuffled(source, tracks), disabled: empty },
        { label: "Add to queue", onSelect: () => tracks.forEach(actions.addToQueue), disabled: empty },
    ];
}
