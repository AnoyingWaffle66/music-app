import type { PlaybackSource, ReportedQueue, ShuffleEdit, ShuffleRecipe, Track } from "@music/shared-types";
import { newSeed, seededRandom, shuffle } from "@music/shuffle";

/** True when `order` holds each index in `0..length-1` exactly once. */
function isPermutation(order: number[] | null, length: number): order is number[] {
    if (!order || order.length !== length) return false;

    const seen = new Array<boolean>(length).fill(false);

    for (const i of order) {
        if (!Number.isInteger(i) || i < 0 || i >= length || seen[i]) return false;
        seen[i] = true;
    }

    return true;
}

/**
 * The shuffled playing order for a main queue of `length` tracks: `anchor`
 * (the track playing when shuffled, or -1) first, the rest shuffled with
 * `seed`. Each entry is an index into the unshuffled queue.
 */
export function shuffledOrder(length: number, anchor: number, seed: number): number[] {
    const others: number[] = [];

    for (let i = 0; i < length; i++) {
        if (i !== anchor) others.push(i);
    }

    const shuffled = shuffle(others, seededRandom(seed));

    return anchor >= 0 && anchor < length ? [anchor, ...shuffled] : shuffled;
}

/**
 * Moving upcoming track `from` to `to` (both positions among the tracks after
 * `current`, wrapping round, and already checked): for each new position in
 * the playing order, the position it came from.
 */
function moveOrder(length: number, current: number, from: number, to: number): number[] {
    const upcoming: number[] = [];

    for (let i = current + 1; i < length; i++) upcoming.push(i);
    for (let i = 0; i < current; i++) upcoming.push(i);

    const reordered = [...upcoming];
    const [moved] = reordered.splice(from, 1);

    reordered.splice(to, 0, moved);

    // Only the rest of the queue is involved: move it in place. Otherwise
    // (a wrapped track) the current track becomes the first and the rest
    // follow in their new order, the same loop as before.
    const tail = length - 1 - current;

    return Math.max(from, to) < tail
        ? [...Array.from({ length: current + 1 }, (_, i) => i), ...reordered.slice(0, tail)]
        : [current, ...reordered];
}

/** A shuffled main queue: the unshuffled tracks and the playing order into them. */
interface ShuffleState<T> {
    original: T[];
    order: number[];
}

/** Removes the track at `index` in the playing order. */
function removeFromShuffle<T>({ original, order }: ShuffleState<T>, index: number): ShuffleState<T> {
    const originalIndex = order[index];

    return {
        original: original.filter((_, i) => i !== originalIndex),
        order: order.filter((_, i) => i !== index).map(i => (i > originalIndex ? i - 1 : i)),
    };
}

/** Removes every copy of the track `id`. */
function removeIdFromShuffle<T>(
    { original, order }: ShuffleState<T>,
    id: string,
    idOf: (item: T) => string
): ShuffleState<T> {
    const newIndex: number[] = [];
    let kept = 0;

    for (const item of original) newIndex.push(idOf(item) === id ? -1 : kept++);

    return {
        original: original.filter(item => idOf(item) !== id),
        order: order.filter(i => newIndex[i] !== -1).map(i => newIndex[i]),
    };
}

function applyEdit<T>(state: ShuffleState<T>, edit: ShuffleEdit, idOf: (item: T) => string): ShuffleState<T> {
    switch (edit.kind) {
        case "move": {
            const moved = moveOrder(state.order.length, edit.current, edit.from, edit.to);

            return { original: state.original, order: moved.map(i => state.order[i]) };
        }
        case "remove":
            return removeFromShuffle(state, edit.index);
        case "removeTrack":
            return removeIdFromShuffle(state, edit.id, idOf);
    }
}

/**
 * Recreates a shuffled main queue from its recipe: the unshuffled track ids
 * and, for each position in the playing order, its index among them.
 */
export function replayShuffle(recipe: ShuffleRecipe): { originalIds: string[]; shuffleOrder: number[] } {
    let state: ShuffleState<string> = {
        original: recipe.baseIds,
        order: shuffledOrder(recipe.baseIds.length, recipe.anchor, recipe.seed),
    };

    for (const edit of recipe.edits) state = applyEdit(state, edit, id => id);

    return { originalIds: state.original, shuffleOrder: state.order };
}

/**
 * A track the user explicitly queued. The same track may be queued multiple
 * times, so each entry carries its own id to tell them apart.
 */
export interface QueueEntry {
    entryId: string;
    track: Track;
}

/**
 * Two-tier playback queue.
 *
 * - The main queue (`tracks`) is the library / album / playlist being played,
 *   with `currentIndex` marking our position in it.
 * - The priority queue (`priority`) holds tracks the user added via
 *   "Add to queue". These play before the main queue resumes.
 *
 * While a priority track is playing it lives in `priorityCurrent` and
 * `currentIndex` stays on the main track that played before it, so the main
 * queue resumes from `currentIndex + 1` once the priority queue drains.
 *
 * Shuffle only reorders the main queue; the priority queue keeps its order
 * and still plays first. While shuffled, `tracks` holds the shuffled order and
 * `originalTracks` the order it came in, so shuffle can be turned off again.
 */
export class PlaybackQueue {
    private tracks: Track[] = [];
    private source: PlaybackSource | null = null;
    private currentIndex = -1;
    private looping = true;

    // The user's shuffle setting. Stays on while the queue is empty so the
    // next source played is shuffled too.
    private shuffleEnabled = false;
    // Set only while `tracks` is shuffled: the unshuffled main queue, and for
    // each shuffled position the index of its track in `originalTracks`.
    private originalTracks: Track[] | null = null;
    private shuffleOrder: number[] | null = null;
    // Set only while shuffled: how to recreate the shuffled order on
    // another device (seed and the edits made since).
    private recipe: ShuffleRecipe | null = null;

    private priority: QueueEntry[] = [];
    private priorityCurrent: QueueEntry | null = null;
    private nextEntryId = 0;

    // Incremented on every mutation so observers can cheaply detect changes.
    private version = 0;

    private changed() {
        this.version++;
    }

    private createEntry(track: Track): QueueEntry {
        return { entryId: `q${++this.nextEntryId}`, track };
    }

    getVersion(): number {
        return this.version;
    }

    /**
     * Replaces the main queue (e.g. when a playlist is played) and selects
     * `startIndex`. Tracks the user added via "Add to queue" stay queued; a
     * playing priority track is abandoned since the new selection replaces it.
     */
    setMain(tracks: Track[], startIndex: number, source: PlaybackSource | null) {
        this.tracks = tracks;
        this.source = source;
        this.currentIndex =
            tracks.length > 0
                ? Math.min(Math.max(startIndex, 0), tracks.length - 1)
                : -1;
        this.priorityCurrent = null;
        this.clearShuffle();

        // The selected track plays first; everything after it is shuffled.
        if (this.shuffleEnabled) this.applyShuffle();

        this.changed();
    }

    /**
     * Restores a previously persisted state. `tracks` is the main queue in its
     * original (unshuffled) order and `shuffleOrder` the saved shuffled order,
     * as returned by {@link getShuffleOrder}. `mainIndex` indexes the playing
     * order (shuffled when shuffle is on) and is clamped into range;
     * `current`, when given, becomes the playing priority track.
     *
     * `recipe`, when given and it recreates a shuffle of `tracks`, is used
     * instead of `shuffleOrder` and kept, so the queue can be handed on.
     */
    restore(
        tracks: Track[],
        mainIndex: number,
        source: PlaybackSource | null,
        priorityTracks: Track[],
        current: Track | null,
        shuffleEnabled = false,
        shuffleOrder: number[] | null = null,
        recipe: ShuffleRecipe | null = null
    ) {
        this.source = source;
        this.shuffleEnabled = shuffleEnabled;
        this.clearShuffle();

        if (shuffleEnabled && recipe) {
            const replayed = replayShuffle(recipe);
            const matches =
                replayed.originalIds.length === tracks.length &&
                replayed.originalIds.every((id, i) => tracks[i].id === id);

            if (matches) {
                shuffleOrder = replayed.shuffleOrder;
                this.recipe = recipe;
            }
        }

        if (shuffleEnabled && isPermutation(shuffleOrder, tracks.length)) {
            this.originalTracks = tracks;
            this.shuffleOrder = shuffleOrder;
            this.tracks = shuffleOrder.map(i => tracks[i]);
        } else {
            this.tracks = tracks;
        }

        this.currentIndex =
            this.tracks.length > 0
                ? Math.min(Math.max(mainIndex, 0), this.tracks.length - 1)
                : -1;

        // Shuffle is on but no usable order was saved: shuffle afresh around
        // the current track.
        if (shuffleEnabled && !this.shuffleOrder) this.applyShuffle();

        this.priority = priorityTracks.map(track => this.createEntry(track));
        this.priorityCurrent = current ? this.createEntry(current) : null;
        this.changed();
    }

    /**
     * Turns shuffle on or off. Turning it on keeps the current main track in
     * place and shuffles every other main-queue track after it; turning it off
     * restores the original order, continuing from the same track. The
     * priority queue is never touched.
     */
    setShuffle(enabled: boolean, seed: number = newSeed()) {
        if (enabled === this.shuffleEnabled) return;

        this.shuffleEnabled = enabled;

        if (enabled) {
            this.applyShuffle(seed);
        } else if (this.originalTracks && this.shuffleOrder) {
            if (this.currentIndex >= 0) {
                this.currentIndex = this.shuffleOrder[this.currentIndex];
            }

            this.tracks = this.originalTracks;
            this.clearShuffle();
        }

        this.changed();
    }

    isShuffled(): boolean {
        return this.shuffleEnabled;
    }

    /**
     * For each position in the playing order, the index of its track in
     * {@link getOriginalTracks}. Null when the queue isn't shuffled.
     */
    getShuffleOrder(): number[] | null {
        return this.shuffleOrder;
    }

    /** The main queue in the order it was played from, ignoring shuffle. */
    getOriginalTracks(): Track[] {
        return this.originalTracks ?? this.tracks;
    }

    /**
     * How to recreate the shuffled order on another device. Null when the
     * queue isn't shuffled, or was restored from a saved order without one.
     */
    getShuffleRecipe(): ShuffleRecipe | null {
        return this.recipe;
    }

    private clearShuffle() {
        this.originalTracks = null;
        this.shuffleOrder = null;
        this.recipe = null;
    }

    /** Notes a change to the shuffled order, so the recipe still recreates it. */
    private recordEdit(edit: ShuffleEdit) {
        if (this.recipe) this.recipe = { ...this.recipe, edits: [...this.recipe.edits, edit] };
    }

    /**
     * Shuffles the main queue by index, so every track stays in it (including
     * duplicates). The current track moves to the front so it keeps playing
     * and the rest follow in an order drawn from `seed`.
     */
    private applyShuffle(seed: number = newSeed()) {
        const original = this.tracks;

        if (original.length === 0) return;

        const current = this.currentIndex;
        const order = shuffledOrder(original.length, current, seed);

        this.originalTracks = original;
        this.shuffleOrder = order;
        this.recipe = { baseIds: original.map(track => track.id), anchor: current, seed, edits: [] };
        this.tracks = order.map(i => original[i]);

        if (current >= 0) this.currentIndex = 0;
    }

    /** Where the main queue came from, or null when it is empty. */
    getSource(): PlaybackSource | null {
        return this.source;
    }

    getTracks(): Track[] {
        return this.tracks;
    }

    getCurrentTrack(): Track | null {
        return this.priorityCurrent?.track ?? this.tracks[this.currentIndex] ?? null;
    }

    /** Index into the main queue. Does not move while priority tracks play. */
    getCurrentIndex(): number {
        return this.currentIndex;
    }

    getMainTrack(): Track | null {
        return this.tracks[this.currentIndex] ?? null;
    }

    getPriorityEntries(): QueueEntry[] {
        return this.priority;
    }

    getPriorityCurrent(): QueueEntry | null {
        return this.priorityCurrent;
    }

    isPlayingFromPriority(): boolean {
        return this.priorityCurrent !== null;
    }

    enqueue(track: Track): QueueEntry {
        const entry = this.createEntry(track);

        // Always replace the array so memoized consumers see a new reference.
        this.priority = [...this.priority, entry];
        this.changed();

        return entry;
    }

    /** Queues a track ahead of everything else the user queued. */
    enqueueNext(track: Track): QueueEntry {
        const entry = this.createEntry(track);

        this.priority = [entry, ...this.priority];
        this.changed();

        return entry;
    }

    removeFromPriority(entryId: string): boolean {
        const remaining = this.priority.filter(entry => entry.entryId !== entryId);

        if (remaining.length === this.priority.length) return false;

        this.priority = remaining;
        this.changed();

        return true;
    }

    /**
     * Plays a specific priority entry immediately. Only that entry is removed;
     * entries ahead of it stay queued.
     */
    playFromPriority(entryId: string): Track | null {
        const entry = this.priority.find(e => e.entryId === entryId);

        if (!entry) return null;

        this.priority = this.priority.filter(e => e !== entry);
        this.priorityCurrent = entry;
        this.changed();

        return entry.track;
    }

    next(): Track | null {
        // Priority tracks play first, even when the main queue has ended and
        // looping is disabled.
        if (this.priority.length > 0) {
            const [entry, ...rest] = this.priority;

            this.priority = rest;
            this.priorityCurrent = entry;
            this.changed();

            return entry.track;
        }

        this.priorityCurrent = null;

        if (this.tracks.length === 0) {
            this.changed();
            return null;
        }

        if (this.currentIndex < this.tracks.length - 1) {
            this.currentIndex++;
        } else if (this.looping) {
            this.currentIndex = 0;
        } else {
            this.changed();
            return null;
        }

        this.changed();
        return this.getCurrentTrack();
    }

    previous(): Track | null {
        // Leaving a priority track returns to the main track that played
        // before it. The priority track is not re-queued.
        if (this.priorityCurrent) {
            this.priorityCurrent = null;
            this.changed();

            return this.getCurrentTrack();
        }

        if (this.tracks.length === 0) return null;

        if (this.currentIndex > 0) {
            this.currentIndex--;
        } else if (this.looping) {
            this.currentIndex = this.tracks.length - 1;
        } else {
            return null;
        }

        this.changed();
        return this.getCurrentTrack();
    }

    setLooping(looping: boolean) {
        this.looping = looping;
    }

    isLooping(): boolean {
        return this.looping;
    }

    /** Moves a queued ("Add to queue") entry to `toIndex` among the queued entries. */
    movePriority(entryId: string, toIndex: number): boolean {
        const from = this.priority.findIndex(entry => entry.entryId === entryId);

        if (from < 0) return false;

        const to = Math.min(Math.max(toIndex, 0), this.priority.length - 1);

        if (to === from) return false;

        const priority = [...this.priority];
        const [moved] = priority.splice(from, 1);

        priority.splice(to, 0, moved);
        this.priority = priority;
        this.changed();

        return true;
    }

    /**
     * The main-queue indices still to play after the current track, in the
     * order they'll play: the rest of the queue, then (when looping) the
     * tracks before the current one, since it starts over.
     */
    getUpcomingIndices(): number[] {
        const indices: number[] = [];

        for (let i = this.currentIndex + 1; i < this.tracks.length; i++) indices.push(i);

        if (this.looping) {
            for (let i = 0; i < this.currentIndex; i++) indices.push(i);
        }

        return indices;
    }

    /**
     * Moves an upcoming main-queue track from one position to another, both
     * positions in {@link getUpcomingIndices}. While shuffled the shuffle
     * order moves with it, so the original order is untouched.
     */
    moveUpcoming(from: number, to: number): boolean {
        const upcoming = this.getUpcomingIndices();
        const last = upcoming.length - 1;

        if (from < 0 || from > last) return false;

        const target = Math.min(Math.max(to, 0), last);

        if (target === from) return false;

        const order = moveOrder(this.tracks.length, this.currentIndex, from, target);

        this.tracks = order.map(i => this.tracks[i]);

        if (this.shuffleOrder) {
            const shuffleOrder = this.shuffleOrder;

            this.shuffleOrder = order.map(i => shuffleOrder[i]);
            this.recordEdit({ kind: "move", current: this.currentIndex, from, to: target });
        }

        this.currentIndex = order.indexOf(this.currentIndex);
        this.changed();

        return true;
    }

    /**
     * Removes one upcoming main-queue track (an index in the playing order
     * other than the current one; one before it only while looping). While
     * shuffled it also leaves the original order, so turning shuffle off
     * doesn't bring it back.
     */
    removeUpcoming(index: number): boolean {
        if (!this.getUpcomingIndices().includes(index)) return false;

        if (this.originalTracks && this.shuffleOrder) {
            const { original, order } = removeFromShuffle(
                { original: this.originalTracks, order: this.shuffleOrder },
                index
            );

            this.originalTracks = original;
            this.shuffleOrder = order;
            this.recordEdit({ kind: "remove", current: this.currentIndex, index });
        }

        this.tracks = this.tracks.filter((_, i) => i !== index);

        if (index < this.currentIndex) this.currentIndex--;

        this.changed();

        return true;
    }

    /** Queues a track ("Add to queue") at `index` among the queued entries. */
    insertPriority(track: Track, index: number): QueueEntry {
        const entry = this.createEntry(track);
        const at = Math.min(Math.max(index, 0), this.priority.length);

        this.priority = [...this.priority.slice(0, at), entry, ...this.priority.slice(at)];
        this.changed();

        return entry;
    }

    /** Selects a main-queue track. The priority queue is left intact. */
    select(index: number): Track | null {
        if (index < 0 || index >= this.tracks.length) {
            return null;
        }

        this.currentIndex = index;
        this.priorityCurrent = null;
        this.changed();

        return this.getCurrentTrack();
    }

    /**
     * Swaps every copy of the track `oldId` for `track` (e.g. after its file
     * was re-tagged or replaced, which can change its uri and id). Order,
     * position and queue entry ids are kept. Returns whether anything changed.
     */
    replaceTrack(oldId: string, track: Track): boolean {
        let found = false;

        const swap = (t: Track) => {
            if (t.id !== oldId) return t;
            found = true;
            return track;
        };

        const swapEntry = (entry: QueueEntry): QueueEntry =>
            entry.track.id === oldId ? { ...entry, track: swap(entry.track) } : entry;

        // New arrays, so observers that compare by reference (e.g. the saved
        // queue snapshot) see the change.
        this.tracks = this.tracks.map(swap);

        if (this.originalTracks) {
            this.originalTracks = this.originalTracks.map(swap);
        }

        this.priority = this.priority.map(swapEntry);

        if (this.recipe && found) {
            const recipe = this.recipe;

            const swapId = (id: string) => (id === oldId ? track.id : id);

            this.recipe = {
                ...recipe,
                baseIds: recipe.baseIds.map(swapId),
                edits: recipe.edits.map(edit => (edit.kind === "removeTrack" ? { ...edit, id: swapId(edit.id) } : edit)),
            };
        }

        if (this.priorityCurrent) {
            this.priorityCurrent = swapEntry(this.priorityCurrent);
        }

        if (found) this.changed();

        return found;
    }

    /**
     * Removes every copy of the track `id` (e.g. after its file was deleted)
     * from the main queue, its shuffle order and the priority queue.
     *
     * When the current track is removed, the queue moves on the way
     * {@link next} would have after it, and `next` is that track (null when
     * nothing is left to play, e.g. the end of a queue that doesn't loop).
     */
    removeTrack(id: string): { removed: boolean; currentRemoved: boolean; next: Track | null } {
        const currentRemoved = this.getCurrentTrack()?.id === id;
        const priorityCurrentRemoved = this.priorityCurrent?.track.id === id;

        const priority = this.priority.filter(entry => entry.track.id !== id);
        const mainRemoved = this.tracks.some(track => track.id === id);
        const removed =
            mainRemoved || priorityCurrentRemoved || priority.length !== this.priority.length;

        if (!removed) return { removed, currentRemoved: false, next: null };

        // New arrays, so observers that compare by reference see the change.
        this.priority = priority;

        if (priorityCurrentRemoved) this.priorityCurrent = null;

        if (mainRemoved) {
            const keptBefore = this.tracks
                .slice(0, Math.max(this.currentIndex, 0))
                .filter(track => track.id !== id).length;
            const mainCurrentRemoved = this.tracks[this.currentIndex]?.id === id;

            if (this.originalTracks && this.shuffleOrder) {
                const { original, order } = removeIdFromShuffle(
                    { original: this.originalTracks, order: this.shuffleOrder },
                    id,
                    track => track.id
                );

                this.originalTracks = original;
                this.shuffleOrder = order;
                this.recordEdit({ kind: "removeTrack", id });
            }

            this.tracks = this.tracks.filter(track => track.id !== id);

            if (this.tracks.length === 0) {
                this.clearShuffle();
                this.currentIndex = -1;
            } else if (this.currentIndex >= 0) {
                // A removed current main track leaves the position on the
                // track before it, so `next` lands on the one after it.
                this.currentIndex = mainCurrentRemoved ? keptBefore - 1 : keptBefore;
            }
        }

        this.changed();

        if (!currentRemoved) return { removed, currentRemoved, next: null };

        // `next` keeps a -1 position from wrapping past the start.
        const next = this.next();

        return { removed, currentRemoved, next };
    }
}

// ---------- Handing the queue to another device ("Play here") ----------

/** The queue to put in a playback report, for another device to take over. */
export function reportQueue(queue: PlaybackQueue): ReportedQueue {
    return {
        source: queue.getSource(),
        trackIds: queue.getTracks().map(track => track.id),
        index: queue.getCurrentIndex(),
        shuffled: queue.isShuffled(),
        shuffle: queue.getShuffleRecipe(),
        priorityIds: queue.getPriorityEntries().map(entry => entry.track.id),
        fromPriority: queue.isPlayingFromPriority(),
    };
}

/** Another device's queue, rebuilt from this library: the arguments for {@link PlaybackQueue.restore}. */
export interface RebuiltQueue {
    /** The main queue, unshuffled. */
    tracks: Track[];
    /** Where the main queue is, in the playing order. */
    mainIndex: number;
    source: PlaybackSource | null;
    priority: Track[];
    /** The queued song playing, if one is. */
    current: Track | null;
    shuffleEnabled: boolean;
    shuffleOrder: number[] | null;
    recipe: ShuffleRecipe | null;
}

/**
 * Position `index` of a list once the items at `missing` positions are gone:
 * the same item, or the one before it when that item is gone too.
 */
function keptIndex(index: number, missing: (position: number) => boolean): number {
    let kept = 0;

    for (let i = 0; i < index; i++) if (!missing(i)) kept++;

    return missing(index) ? kept - 1 : kept;
}

/**
 * Rebuilds the queue another device reported, with this library's tracks
 * (songs it doesn't have are left out). The order is kept exactly, shuffle
 * included. `trackId` is the song it plays; `shuffleFallback` the shuffle
 * setting to use when the report doesn't say (an older app). Null when
 * nothing of it can be played here.
 */
export function rebuildReportedQueue(
    reported: ReportedQueue,
    trackId: string,
    byId: ReadonlyMap<string, Track>,
    shuffleFallback: boolean
): RebuiltQueue | null {
    const have = (id: string) => byId.has(id);
    const find = (id: string) => byId.get(id) as Track;

    const priority = (reported.priorityIds ?? []).filter(have).map(find);

    // Older apps don't say: the song isn't the main queue's, so it's a queued one.
    const fromPriority = reported.fromPriority ?? reported.trackIds[reported.index] !== trackId;
    const current = fromPriority ? (byId.get(trackId) ?? null) : null;

    if (fromPriority && !current) return null;

    const shuffleEnabled = reported.shuffled ?? shuffleFallback;
    const recipe = reported.shuffled ? (reported.shuffle ?? null) : null;

    let tracks: Track[] | null = null;
    let mainIndex = -1;
    let shuffleOrder: number[] | null = null;
    let keptRecipe: ShuffleRecipe | null = null;

    if (recipe) {
        // Only if the recipe recreates the order reported; then drop the songs
        // this library lacks the way removing them there would have.
        const sent = replayShuffle(recipe);
        const playing = sent.shuffleOrder.map(i => sent.originalIds[i]);
        const matches =
            playing.length === reported.trackIds.length && playing.every((id, i) => id === reported.trackIds[i]);

        if (matches) {
            keptRecipe = dropFromRecipe(recipe, id => !have(id));

            const rebuilt = replayShuffle(keptRecipe);

            tracks = rebuilt.originalIds.map(find);
            shuffleOrder = rebuilt.shuffleOrder;
            mainIndex = keptIndex(reported.index, i => !have(playing[i]));
        }
    }

    if (!tracks) {
        tracks = reported.trackIds.filter(have).map(find);
        mainIndex = keptIndex(reported.index, i => !have(reported.trackIds[i]));

        // Shuffled, but no way to recreate the original order: keep playing
        // in this order (turning shuffle off leaves it as it is).
        if (shuffleEnabled) shuffleOrder = tracks.map((_, i) => i);
    }

    const playingOrder = shuffleOrder ? shuffleOrder.map(i => tracks[i]) : tracks;

    // The song playing there isn't in this library's copy of its queue: just
    // that song, and the queued ones.
    if (!fromPriority && playingOrder[mainIndex]?.id !== trackId) {
        const track = byId.get(trackId);

        if (!track) return null;

        return {
            tracks: [track],
            mainIndex: 0,
            source: reported.source,
            priority,
            current: null,
            shuffleEnabled,
            shuffleOrder: shuffleEnabled ? [0] : null,
            recipe: null,
        };
    }

    return {
        tracks,
        mainIndex: Math.max(mainIndex, 0),
        source: tracks.length > 0 ? reported.source : null,
        priority,
        current,
        shuffleEnabled,
        shuffleOrder,
        recipe: keptRecipe,
    };
}

/** Whether a saved value is a {@link ShuffleRecipe}. */
export function isShuffleRecipe(value: unknown): value is ShuffleRecipe {
    if (value === null || typeof value !== "object") return false;

    const recipe = value as Record<string, unknown>;
    const isIndex = (n: unknown) => Number.isInteger(n);

    return (
        Array.isArray(recipe.baseIds) &&
        recipe.baseIds.every(id => typeof id === "string") &&
        isIndex(recipe.anchor) &&
        isIndex(recipe.seed) &&
        Array.isArray(recipe.edits) &&
        recipe.edits.every((edit: unknown) => {
            if (edit === null || typeof edit !== "object") return false;
            const e = edit as Record<string, unknown>;
            if (e.kind === "move") return isIndex(e.current) && isIndex(e.from) && isIndex(e.to);
            if (e.kind === "remove") return isIndex(e.current) && isIndex(e.index);
            return e.kind === "removeTrack" && typeof e.id === "string";
        })
    );
}

/**
 * `recipe` for a main queue that has since lost the tracks `missing` says
 * are gone (e.g. songs deleted while the app was closed).
 */
export function dropFromRecipe(recipe: ShuffleRecipe, missing: (id: string) => boolean): ShuffleRecipe {
    const { originalIds } = replayShuffle(recipe);
    const gone = [...new Set(originalIds.filter(missing))];

    if (gone.length === 0) return recipe;

    return { ...recipe, edits: [...recipe.edits, ...gone.map(id => ({ kind: "removeTrack" as const, id }))] };
}
