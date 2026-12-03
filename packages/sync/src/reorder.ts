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

/**
 * New `likedAt` times that put Liked Songs (shown newest first) in
 * `orderedIds` order. Songs that keep their order relative to each other
 * (the longest such run) keep their times; each run of moved songs gets
 * times spread between its neighbours'. Only changed likes are returned, so
 * one dragged song is one change.
 */
export function likedAtForOrder(
    likes: readonly { trackId: string; likedAt: string }[],
    orderedIds: readonly string[]
): { trackId: string; likedAt: string }[] {
    const time = new Map(likes.map(like => [like.trackId, Date.parse(like.likedAt)]));
    const ids = orderedIds.filter(id => time.has(id));
    if (ids.length === 0) return [];

    // Where each song was (newest first), then the longest run still in that order.
    const shown = [...likes].sort((a, b) => b.likedAt.localeCompare(a.likedAt)).map(like => like.trackId);
    const rankOf = new Map(shown.map((id, rank) => [id, rank]));
    const kept = longestIncreasing(ids.map(id => rankOf.get(id)!));

    const changes: { trackId: string; likedAt: string }[] = [];
    let index = 0;
    while (index < ids.length) {
        if (kept.has(index)) {
            index++;
            continue;
        }
        let end = index;
        while (end < ids.length && !kept.has(end)) end++;

        const newer = index > 0 ? time.get(ids[index - 1])! : null;
        const older = end < ids.length ? time.get(ids[end])! : null;
        const count = end - index;

        for (let i = 0; i < count; i++) {
            const at =
                newer !== null && older !== null
                    ? newer - ((newer - older) * (i + 1)) / (count + 1)
                    : newer !== null
                      ? newer - (i + 1) * 1000
                      : older! + (count - i) * 1000;
            const likedAt = new Date(Math.round(at)).toISOString();
            time.set(ids[index + i], Math.round(at));
            changes.push({ trackId: ids[index + i], likedAt });
        }
        index = end;
    }
    return changes;
}

/** Indices of one longest strictly increasing subsequence of `values`. */
function longestIncreasing(values: number[]): Set<number> {
    const tails: number[] = []; // index into values of the smallest tail per length
    const previous = new Array<number>(values.length).fill(-1);

    values.forEach((value, i) => {
        let low = 0;
        let high = tails.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (values[tails[mid]] < value) low = mid + 1;
            else high = mid;
        }
        if (low > 0) previous[i] = tails[low - 1];
        tails[low] = i;
    });

    const result = new Set<number>();
    for (let i = tails.length > 0 ? tails[tails.length - 1] : -1; i >= 0; i = previous[i]) result.add(i);
    return result;
}
