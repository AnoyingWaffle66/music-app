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
