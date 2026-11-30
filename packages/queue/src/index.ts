import type { PlaybackSource, Track } from "@music/shared-types";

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
 */
export class PlaybackQueue {
    private tracks: Track[] = [];
    private source: PlaybackSource | null = null;
    private currentIndex = -1;
    private looping = true;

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
        this.changed();
    }

    /**
     * Restores a previously persisted state. `mainIndex` is clamped into
     * range; `current`, when given, becomes the playing priority track.
     */
    restore(
        tracks: Track[],
        mainIndex: number,
        source: PlaybackSource | null,
        priorityTracks: Track[],
        current: Track | null
    ) {
        this.tracks = tracks;
        this.source = source;
        this.currentIndex =
            tracks.length > 0
                ? Math.min(Math.max(mainIndex, 0), tracks.length - 1)
                : -1;
        this.priority = priorityTracks.map(track => this.createEntry(track));
        this.priorityCurrent = current ? this.createEntry(current) : null;
        this.changed();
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
}
