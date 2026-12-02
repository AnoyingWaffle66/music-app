/**
 * Returns `entries` with `entryId` moved to `toIndex` (its index in the
 * result, clamped). Returns the same array when nothing moves.
 */
export function moveEntry<T extends { entryId: string }>(
    entries: T[],
    entryId: string,
    toIndex: number
): T[] {
    const from = entries.findIndex(entry => entry.entryId === entryId);

    if (from < 0) throw new Error(`Playlist entry not found: ${entryId}`);

    const to = Math.min(Math.max(toIndex, 0), entries.length - 1);

    if (to === from) return entries;

    const result = [...entries];
    const [moved] = result.splice(from, 1);

    result.splice(to, 0, moved);

    return result;
}

/**
 * Where to move `entryId` in the full `entries` list so that, among the
 * entries in `visibleIds` (the ones shown in order; others are hidden, e.g.
 * deleted songs), it ends up at `visibleTo`. Hidden entries keep their
 * places relative to their visible neighbours. The result is a `toIndex` for
 * {@link moveEntry}.
 */
export function visibleToFullIndex<T extends { entryId: string }>(
    entries: T[],
    visibleIds: string[],
    entryId: string,
    visibleTo: number
): number {
    const others = entries.filter(entry => entry.entryId !== entryId);
    const visibleOthers = visibleIds.filter(id => id !== entryId);
    const to = Math.min(Math.max(visibleTo, 0), visibleOthers.length);

    if (visibleOthers.length === 0) return entries.findIndex(entry => entry.entryId === entryId);

    // Just before the visible entry it lands in front of, or just after the
    // last visible one.
    if (to < visibleOthers.length) {
        return others.findIndex(entry => entry.entryId === visibleOthers[to]);
    }

    return others.findIndex(entry => entry.entryId === visibleOthers[to - 1]) + 1;
}
