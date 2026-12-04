import type { PlaybackSource, Track } from "@music/shared-types";
import { shuffle } from "@music/shuffle";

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
     */
    restore(
        tracks: Track[],
        mainIndex: number,
        source: PlaybackSource | null,
        priorityTracks: Track[],
        current: Track | null,
        shuffleEnabled = false,
        shuffleOrder: number[] | null = null
    ) {
        this.source = source;
        this.shuffleEnabled = shuffleEnabled;
        this.clearShuffle();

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
    setShuffle(enabled: boolean, random: () => number = Math.random) {
        if (enabled === this.shuffleEnabled) return;

        this.shuffleEnabled = enabled;

        if (enabled) {
            this.applyShuffle(random);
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

    private clearShuffle() {
        this.originalTracks = null;
        this.shuffleOrder = null;
    }

    /**
     * Shuffles the main queue by index, so every track stays in it (including
     * duplicates). The current track moves to the front so it keeps playing
     * and the rest follow in random order.
     */
    private applyShuffle(random: () => number = Math.random) {
        const original = this.tracks;

        if (original.length === 0) return;

        const current = this.currentIndex;
        const others: number[] = [];

        for (let i = 0; i < original.length; i++) {
            if (i !== current) others.push(i);
        }

        const order = current >= 0 ? [current, ...shuffle(others, random)] : shuffle(others, random);

        this.originalTracks = original;
        this.shuffleOrder = order;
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

    /** The track that would play next, without consuming a queue entry. */
    peekNext(): Track | null {
        return this.priority[0]?.track ??
            this.tracks[this.currentIndex + 1] ??
            (this.looping ? this.tracks[0] : undefined) ??
            null;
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

        const reordered = [...upcoming];
        const [moved] = reordered.splice(from, 1);

        reordered.splice(target, 0, moved);

        // Only the rest of the queue is involved: move it in place. Otherwise
        // (a wrapped track) the current track becomes the first and the rest
        // follow in their new order, the same loop as before.
        const tail = this.tracks.length - 1 - this.currentIndex;
        const order =
            Math.max(from, target) < tail
                ? [...Array.from({ length: this.currentIndex + 1 }, (_, i) => i), ...reordered.slice(0, tail)]
                : [this.currentIndex, ...reordered];

        this.tracks = order.map(i => this.tracks[i]);

        if (this.shuffleOrder) {
            const shuffleOrder = this.shuffleOrder;

            this.shuffleOrder = order.map(i => shuffleOrder[i]);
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
            const originalIndex = this.shuffleOrder[index];

            this.originalTracks = this.originalTracks.filter((_, i) => i !== originalIndex);
            this.shuffleOrder = this.shuffleOrder
                .filter((_, i) => i !== index)
                .map(i => (i > originalIndex ? i - 1 : i));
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
                const original = this.originalTracks;
                const newIndex: number[] = [];
                let kept = 0;

                for (const track of original) newIndex.push(track.id === id ? -1 : kept++);

                this.shuffleOrder = this.shuffleOrder
                    .filter(i => newIndex[i] !== -1)
                    .map(i => newIndex[i]);
                this.originalTracks = original.filter(track => track.id !== id);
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
