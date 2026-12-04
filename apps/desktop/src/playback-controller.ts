
import {
    type PlaybackController,
    PlaybackProgress,
    type PlaybackSource,
    type Track
} from "@music/shared-types";
import { PlaybackQueue } from "@music/queue";
import { invoke } from "@tauri-apps/api/core";
import { PlaybackState } from "./enums/PlaybackState";

export interface PlaybackSnapshot {
    state: PlaybackState;
    position: number;
    duration: number;
    volume: number;
    status: string;
    looping: boolean;
    /** The current song plays over and over (Next still moves on). */
    repeatOne: boolean;
    shuffle: boolean;
    // Mirrors PlaybackQueue.getVersion() so React re-renders on queue changes
    // that don't otherwise touch playback state (e.g. "Add to queue").
    queueVersion: number;
}

interface PlaybackStatus {
    loadId: number;
    sequence: number;
    uri: string;
    duration: number | null;
    position: number;
    finished: boolean;
}

/**
 * The backend reports the decoder's duration, which is unknown for some files
 * (e.g. MP3s without a Xing header). Fall back to the duration the library
 * scan read from the file's tags.
 */
function resolveDuration(decoded: number | null, track: Track): number {
    return decoded ?? track.duration ?? 0;
}

export class PlaybackControllerDesktop implements PlaybackController {
    queue = new PlaybackQueue();
    playbackProgress = new PlaybackProgress();

    private snapshot: PlaybackSnapshot = {
        state: PlaybackState.STOPPED,
        position: 0,
        duration: 0,
        volume: 0.05,
        status: "Fine",
        looping: true,
        repeatOne: false,
        shuffle: false,
        queueVersion: 0
    };

    private listeners = new Set<() => void>();

    private progressInterval: ReturnType<typeof setInterval> | null = null;
    private requestInProgress = false;
    private changingPosition = false;
    private loadId = Date.now();
    private activeLoad: number | null = null;
    private sequence = 0;
    private revision = 0;
    private stagedUri: string | null = null;
    private editingTracks = new Map<string, number>();
    // Set while the current track's file is being replaced; the player has
    // released it, so status polls would report errors or a false "finished".
    private replacingFile = false;

    subscribe = (listener: () => void) => {
        this.listeners.add(listener);

        return () => {
            this.listeners.delete(listener);
        };
    };

    getSnapshot = (): PlaybackSnapshot => {
        return this.snapshot;
    };

    private updateSnapshot(update: Partial<PlaybackSnapshot>) {
        this.snapshot = {
            ...this.snapshot,
            ...update,
            queueVersion: this.queue.getVersion()
        };

        void this.prepareNext();
        this.listeners.forEach(listener => listener());
    }

    private nextTrack(): Track | null {
        return this.snapshot.repeatOne ? this.queue.getCurrentTrack() : this.queue.peekNext();
    }

    private async prepareNext(track = this.nextTrack()): Promise<void> {
        if (this.activeLoad === null) return;
        const path = track && !this.editingTracks.has(track.id) ? track.uri : null;
        if (path === this.stagedUri) return;
        this.stagedUri = path;

        try {
            await invoke("prepare_next_file", {
                path,
                loadId: this.activeLoad,
                sequence: this.sequence,
                revision: ++this.revision,
            });
        } catch {
            // At EOF the regular load path can retry or skip an unavailable track.
        }
    }

    private async loadTrack(track: Track, paused: boolean): Promise<number | undefined> {
        this.stopProgressPolling();
        void this.prepareNext(null);
        this.activeLoad = null;
        const loadId = ++this.loadId;

        try {
            const duration = await invoke<number | null>("load_file", { path: track.uri, loadId, paused });
            if (loadId !== this.loadId) return;

            this.activeLoad = loadId;
            this.sequence = 0;
            this.stagedUri = null;
            return resolveDuration(duration, track);
        } catch (error) {
            if (loadId === this.loadId) throw error;
        }
    }

    private async releaseTrack(): Promise<void> {
        this.activeLoad = null;
        await invoke("release_file", { loadId: ++this.loadId });
    }

    /** Edits can replace a file the native player has already opened for its next track. */
    private async editUpcoming<T>(trackId: string, operation: () => Promise<T>): Promise<T> {
        this.editingTracks.set(trackId, (this.editingTracks.get(trackId) ?? 0) + 1);
        try {
            await this.prepareNext();
            return await operation();
        } finally {
            const remaining = (this.editingTracks.get(trackId) ?? 1) - 1;
            if (remaining > 0) this.editingTracks.set(trackId, remaining);
            else this.editingTracks.delete(trackId);
            this.updateSnapshot({});
        }
    }

    private setError(error: unknown) {
        const message = String(error);

        console.error(message);
        this.updateSnapshot({
            status: `Error: ${message}`
        });
    }

    /** Songs skipped in a row because they can't play offline. */
    private offlineSkips = 0;

    /**
     * Offline, a server song that isn't saved on this device can't play:
     * say so and go on to the next one (but not round the whole queue).
     * Returns whether it skipped.
     */
    private async skipIfOffline(error: unknown, track: Track): Promise<boolean> {
        const message = String(error);
        const offline = message.includes("no connection to the server") || message.includes("Couldn't reach the server");

        if (!offline || this.offlineSkips >= this.queue.getTracks().length) {
            this.offlineSkips = 0;
            return false;
        }

        this.offlineSkips++;
        const { notify } = await import("./stores/ui-store");
        notify(`“${track.title}” isn't saved on this device. Skipping it while offline.`);

        const next = this.queue.next();
        if (!next) return false;

        await this.play();
        return true;
    }

    /**
     * Replaces the main queue with `tracks` (a playlist, the library, ...) and
     * starts playing at `startIndex`. "Add to queue" tracks stay queued.
     */
    async playSource(
        source: PlaybackSource,
        tracks: Track[],
        startIndex = 0
    ): Promise<void> {
        if (tracks.length === 0) {
            this.updateSnapshot({ status: "Nothing to play" });
            return;
        }

        this.queue.setMain(tracks, startIndex, source);
        await this.play();
    }

    async play(): Promise<void> {
        const track = this.queue.getCurrentTrack();

        if (!track) {
            this.updateSnapshot({
                status: "No track selected"
            });
            return;
        }

        try {
            const duration = await this.loadTrack(track, false);
            if (duration === undefined) return;

            this.playbackProgress.isPlaying = true;

            this.playbackProgress.setDuration(duration);
            this.playbackProgress.setPosition(0);

            this.updateSnapshot({
                state: PlaybackState.PLAYING,
                position: 0,
                duration,
                status: "Fine"
            });

            this.offlineSkips = 0;
            this.startProgressPolling();
        } catch (error) {
            if (!(await this.skipIfOffline(error, track))) this.setError(error);
        }
    }

    async pause(): Promise<void> {
        try {
            await invoke("pause_file");

            this.playbackProgress.isPlaying = false;
            this.stopProgressPolling();

            this.updateSnapshot({
                state: PlaybackState.PAUSED
            });
        } catch (error) {
            this.setError(error);
        }
    }

    async resume(): Promise<void> {
        try {
            await invoke("resume_file");

            this.playbackProgress.isPlaying = true;

            this.updateSnapshot({
                state: PlaybackState.PLAYING
            });

            this.startProgressPolling();
        } catch (error) {
            this.setError(error);
        }
    }

    async next(): Promise<Track | null> {
        const track = this.queue.next();

        if (!track) {
            this.stopProgressPolling();
            this.playbackProgress.isPlaying = false;

            this.updateSnapshot({
                state: PlaybackState.STOPPED
            });

            try {
                await this.releaseTrack();
            } catch (error) {
                this.setError(error);
            }
            return null;
        }

        await this.play();
        return track;
    }

    async previous(): Promise<Track | null> {
        const track = this.queue.previous();

        if (!track) return null;

        await this.play();
        return track;
    }

    async seek(position: number): Promise<void> {
        this.changingPosition = true;

        try {
            await invoke("seek_file", {
                location: position
            });

            this.playbackProgress.setPosition(position);

            this.updateSnapshot({
                position
            });
        } catch (error) {
            this.setError(error);
        } finally {
            this.changingPosition = false;
        }
    }

    async setVolume(volume: number): Promise<void> {
        try {
            await invoke("set_volume", {
                volume
            });

            this.updateSnapshot({
                volume
            });
        } catch (error) {
            this.setError(error);
        }
    }

    private startProgressPolling() {
        this.stopProgressPolling();

        this.progressInterval = setInterval(() => {
            void this.updateProgress();
        }, 100);
    }

    private stopProgressPolling() {
        if (this.progressInterval !== null) {
            clearInterval(this.progressInterval);
            this.progressInterval = null;
        }
    }

    private async updateProgress() {
        const activeLoad = this.activeLoad;
        if (activeLoad === null || this.requestInProgress || this.changingPosition || this.replacingFile) return;

        this.requestInProgress = true;

        try {
            const { loadId, sequence, uri, duration, position, finished } =
                await invoke<PlaybackStatus>("get_playback_status");

            if (loadId !== this.activeLoad || this.changingPosition || this.replacingFile ||
                this.snapshot.state !== PlaybackState.PLAYING) return;

            if (sequence !== this.sequence) {
                this.sequence = sequence;
                this.stagedUri = null;
                const track = this.nextTrack();

                if (!track || track.uri !== uri) {
                    // The queue changed just as the audio device took the previous successor.
                    if (this.snapshot.repeatOne) await this.play();
                    else await this.next();
                    return;
                }

                if (!this.snapshot.repeatOne) this.queue.next();
                const trackDuration = resolveDuration(duration, track);
                this.playbackProgress.setDuration(trackDuration);
                this.playbackProgress.setPosition(position);
                this.updateSnapshot({ duration: trackDuration, position });
                return;
            }

            if (finished) {
                // Repeat one: the song starts over instead of moving on.
                if (this.snapshot.repeatOne && this.queue.getCurrentTrack()) await this.play();
                else await this.next();
                return;
            }

            this.playbackProgress.setPosition(position);

            this.updateSnapshot({
                position
            });
        } catch (error) {
            if (activeLoad === this.activeLoad) this.setError(error);
        } finally {
            this.requestInProgress = false;
        }
    }

    /**
     * Runs `operation`, which rewrites or replaces the file of the track
     * `trackId` and resolves to the re-read track. If that track is the one
     * loaded in the player, the player first lets go of the file, and
     * afterwards the new file is loaded at the same position (clamped to its
     * new length) and in the same play/pause state. If the operation fails,
     * the old file is reloaded instead. Every queued copy of the track is
     * updated either way.
     */
    async replaceTrackFile<T extends { track: Track }>(
        trackId: string,
        operation: () => Promise<T>
    ): Promise<T> {
        const current = this.queue.getCurrentTrack();
        const { state, position } = this.snapshot;

        if (current?.id !== trackId || state === PlaybackState.STOPPED || this.replacingFile) {
            return this.editUpcoming(trackId, async () => {
                const result = await operation();
                this.queue.replaceTrack(trackId, result.track);
                return result;
            });
        }

        const wasPlaying = state === PlaybackState.PLAYING;

        this.replacingFile = true;
        this.stopProgressPolling();

        try {
            await this.releaseTrack();

            let result: T | undefined;
            let failure: unknown;

            try {
                result = await operation();
                this.queue.replaceTrack(trackId, result.track);
            } catch (error) {
                failure = error;
            }

            // Reload unless the user moved on to another song meanwhile.
            const track = this.queue.getCurrentTrack();
            const reloadId = result ? result.track.id : trackId;

            if (track && track.id === reloadId) {
                await this.reload(track, position, wasPlaying);
            } else {
                this.updateSnapshot({});
            }

            if (failure !== undefined || !result) throw failure;

            return result;
        } finally {
            this.replacingFile = false;

            if (this.playbackProgress.isPlaying) this.startProgressPolling();
        }
    }

    /**
     * Runs `operation`, which deletes the file of the track `trackId`, then
     * removes every queued copy of that track. If it's the current track, the
     * player first lets go of the file; afterwards the queue moves on to the
     * next track, which plays if the deleted one was playing and is loaded
     * paused otherwise. When nothing is left the player stops. If the
     * operation fails, the track is reloaded where it was.
     */
    async removeTrackFile<T>(trackId: string, operation: () => Promise<T>): Promise<T> {
        const current = this.queue.getCurrentTrack();
        const { state, position } = this.snapshot;

        if (current?.id !== trackId || this.replacingFile) {
            return this.editUpcoming(trackId, async () => {
                const result = await operation();
                this.queue.removeTrack(trackId);
                return result;
            });
        }

        const wasPlaying = state === PlaybackState.PLAYING;
        const wasLoaded = state !== PlaybackState.STOPPED;

        this.replacingFile = true;
        this.stopProgressPolling();

        try {
            // Even a stopped player may still hold the file it last played.
            await this.releaseTrack();

            let result: T;

            try {
                result = await operation();
            } catch (error) {
                // Put the song back unless the user moved on meanwhile.
                const track = this.queue.getCurrentTrack();

                if (wasLoaded && track?.id === trackId) await this.reload(track, position, wasPlaying);
                else this.updateSnapshot({});

                throw error;
            }

            // The user may have skipped to another song while the file was
            // being deleted; then only the queued copies need removing.
            const stillCurrent = this.queue.getCurrentTrack()?.id === trackId;
            const { next } = this.queue.removeTrack(trackId);

            if (!stillCurrent) {
                this.updateSnapshot({});
            } else if (next && wasPlaying) {
                // `play` starts polling itself.
                this.replacingFile = false;
                await this.play();
            } else if (next && wasLoaded) {
                await this.reload(next, 0, false);
            } else {
                this.playbackProgress.isPlaying = false;
                this.playbackProgress.setPosition(0);
                this.updateSnapshot({
                    state: PlaybackState.STOPPED,
                    position: 0,
                    duration: next?.duration ?? 0,
                    status: "Fine",
                });
            }

            return result;
        } finally {
            this.replacingFile = false;

            if (this.playbackProgress.isPlaying) this.startProgressPolling();
        }
    }

    /** Loads `track` at `position`, playing or paused. */
    private async reload(track: Track, position: number, play: boolean): Promise<void> {
        try {
            const duration = await this.loadTrack(track, true);
            if (duration === undefined) return;
            const resumeAt = Math.max(0, Math.min(position, duration - 1));

            if (resumeAt > 0) {
                await invoke("seek_file", { location: resumeAt });
            }

            if (play) await invoke("resume_file");

            this.playbackProgress.isPlaying = play;
            this.playbackProgress.setDuration(duration);
            this.playbackProgress.setPosition(resumeAt);

            this.updateSnapshot({
                state: play ? PlaybackState.PLAYING : PlaybackState.PAUSED,
                position: resumeAt,
                duration,
                status: "Fine",
            });
        } catch (error) {
            this.playbackProgress.isPlaying = false;
            this.updateSnapshot({ state: PlaybackState.PAUSED });
            this.setError(error);
        }
    }

    previewPosition(position: number) {
        this.changingPosition = true;

        this.updateSnapshot({
            position
        });
    }

    setLooping(looping: boolean): void {
        this.queue.setLooping(looping);

        this.updateSnapshot({
            looping
        });
    }

    setRepeatOne(repeatOne: boolean): void {
        this.updateSnapshot({
            repeatOne
        });
    }

    /** The repeat button: off → the whole queue → this song → off. */
    cycleRepeat(): { looping: boolean; repeatOne: boolean } {
        const { looping, repeatOne } = this.snapshot;

        if (repeatOne) {
            this.setRepeatOne(false);
            this.setLooping(false);
        } else if (looping) {
            this.setRepeatOne(true);
        } else {
            this.setLooping(true);
        }

        return { looping: this.snapshot.looping, repeatOne: this.snapshot.repeatOne };
    }

    /** Shuffles or unshuffles the main queue; the priority queue is untouched. */
    setShuffle(shuffle: boolean): void {
        this.queue.setShuffle(shuffle);

        this.updateSnapshot({
            shuffle
        });
    }

    addToQueue(track: Track): void {
        this.queue.enqueue(track);
        this.updateSnapshot({});
    }

    playNext(track: Track): void {
        this.queue.enqueueNext(track);
        this.updateSnapshot({});
    }

    removeFromQueue(entryId: string): void {
        if (this.queue.removeFromPriority(entryId)) {
            this.updateSnapshot({});
        }
    }

    /** Empties the queued ("Add to queue") songs. */
    clearQueued(): void {
        const entries = this.queue.getPriorityEntries();

        if (entries.length === 0) return;

        entries.forEach(entry => this.queue.removeFromPriority(entry.entryId));
        this.updateSnapshot({});
    }

    /** Moves a queued entry to `toIndex` among the queued entries. */
    moveQueued(entryId: string, toIndex: number): void {
        if (this.queue.movePriority(entryId, toIndex)) this.updateSnapshot({});
    }

    /** Moves an upcoming song of the source (positions among the upcoming songs). */
    moveUpcoming(from: number, to: number): void {
        if (this.queue.moveUpcoming(from, to)) this.updateSnapshot({});
    }

    /**
     * Takes an upcoming song of the source (an index into the playing order)
     * into the queued songs at `position`.
     */
    queueUpcoming(index: number, position: number): void {
        const track = this.queue.getTracks()[index];

        if (!track || !this.queue.removeUpcoming(index)) return;

        this.queue.insertPriority(track, position);
        this.updateSnapshot({});
    }

    /** Takes an upcoming song of the source (an index into the playing order) out of the queue. */
    removeUpcoming(index: number): void {
        if (this.queue.removeUpcoming(index)) this.updateSnapshot({});
    }

    async playPriorityEntry(entryId: string): Promise<void> {
        const track = this.queue.playFromPriority(entryId);

        if (!track) return;

        await this.play();
    }

    async selectTrack(index: number, autoPlay = true): Promise<void> {
        const track = this.queue.select(index);

        if (!track) return;

        if (autoPlay) {
            await this.play();
        } else {
            await this.loadCurrentTrack();
        }
    }

    /**
     * Loads the queue's current track into the player without starting
     * playback (used when restoring a session).
     */
    async loadCurrentTrack(): Promise<void> {
        const track = this.queue.getCurrentTrack();

        if (!track) return;

        try {
            const duration = await this.loadTrack(track, true);
            if (duration === undefined) return;

            this.playbackProgress.isPlaying = false;
            this.playbackProgress.setDuration(duration);
            this.playbackProgress.setPosition(0);

            this.updateSnapshot({
                state: PlaybackState.PAUSED,
                position: 0,
                duration,
                status: "Fine",
            });
        } catch (error) {
            this.setError(error);
        }
    }
}
