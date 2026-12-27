import { createAudioPlaylist, setAudioModeAsync, type AudioPlaylist, type AudioPlaylistStatus } from "expo-audio";
import type { PlaybackReport } from "@music/api-client";
import { dropFromRecipe, isShuffleRecipe, PlaybackQueue, reportQueue, type RebuiltQueue } from "@music/queue";
import type { PlaybackSource, ShuffleRecipe, Track } from "@music/shared-types";
import type { SyncedPlayer } from "@music/sync";
import { readJson, writeJson } from "../platform/storage";
import { settings, updateSettings } from "../settings";
import { notify } from "../ui/toast-store";
import { ensureCover } from "./covers";
import { measureSoon, readyToPlay } from "./equalizer";
import { ensureSong, localSong, onSongFilesChanged } from "./song-cache";

/**
 * The phone's player. The queue (`@music/queue`, as on the desktop) decides
 * what plays; the native playlist holds only a window of it — the previous,
 * current and next songs, as files on the phone — so the lock screen's
 * next/previous buttons work and songs follow each other without a gap.
 * The window is matched back to the queue by track id after every change.
 */

const RESTART_THRESHOLD_SECONDS = 3;
const SAVE_KEY = "music-playback";
const SAVE_DELAY_MS = 2000;
/** How long a tap's result is shown before the native player confirms it (or not). */
const PENDING_MS = 1500;
/**
 * How long the native player may stay "buffering" after being asked to play
 * before it's taken to be stuck. Songs play from files on the phone, so a
 * healthy player starts in well under a second.
 */
const STALL_MS = 6000;

export interface PlayerSnapshot {
    track: Track | null;
    playing: boolean;
    /** Fetching the song from the server before it can play. */
    loading: boolean;
    position: number;
    /** When `position` was true (ms since the epoch): it moves on from there while playing. */
    positionAt: number;
    duration: number;
    queueVersion: number;
    /** What next/previous would play: for the covers either side of the current one. */
    next: Track | null;
    previous: Track | null;
    shuffle: boolean;
    looping: boolean;
    repeatOne: boolean;
    sleep: SleepTimer;
    source: PlaybackSource | null;
}

/** Pausing later: at a time, or once this song ends. */
export type SleepTimer = { kind: "off" } | { kind: "at"; endsAt: number } | { kind: "endOfSong" };

interface SavedPlayback {
    trackIds: string[];
    index: number;
    source: PlaybackSource | null;
    shuffleOrder: number[] | null;
    /** How the shuffle was made, to hand it to another device (absent in older saves). */
    shuffleRecipe?: ShuffleRecipe | null;
    priorityIds: string[];
    currentPriorityId: string | null;
    position: number;
}

export class PlayerController implements SyncedPlayer {
    readonly queue = new PlaybackQueue();
    private playlist: AudioPlaylist | null = null;
    /** Track ids in the native playlist, in its order. */
    private windowIds: string[] = [];
    /** What each song in the window plays from: its file can move (kept for a playlist, or let go of). */
    private windowUris = new Map<string, string>();
    /** The native player hit an error: it plays nothing more, whatever it's given, until it's replaced. */
    private broken = false;
    private listeners = new Set<() => void>();
    private snapshot: PlayerSnapshot;
    private nativeStatus: AudioPlaylistStatus | null = null;
    /** The song `nativeStatus` describes (the window shifts under it as neighbours come and go). */
    private statusTrackId: string | null = null;
    /** When `nativeStatus` arrived. */
    private statusAt = 0;
    /** Play/pause as tapped, shown until the native player agrees. */
    private pendingPlaying: boolean | null = null;
    /** A position to show until the native player reports it (after a seek, or where a pause stopped). */
    private pendingPosition: number | null = null;
    private pendingTimer: ReturnType<typeof setTimeout> | null = null;
    /** Bumped on every load, so a slow fetch can't start an older song. */
    private loadToken = 0;
    private loading = false;
    /** The user wants sound: false after pause, true after play. */
    private wantsPlaying = false;
    private saveTimer: ReturnType<typeof setTimeout> | null = null;
    private repeatOne = false;
    private sleep: SleepTimer = { kind: "off" };
    private sleepTimer: ReturnType<typeof setTimeout> | null = null;
    private stallTimer: ReturnType<typeof setTimeout> | null = null;
    /** The song the native player was last rebuilt for, so a song that never starts isn't retried forever. */
    private rebuiltFor: string | null = null;

    constructor() {
        const { shuffle, looping, repeatOne } = settings();
        this.queue.setShuffle(shuffle);
        this.queue.setLooping(looping);
        this.repeatOne = repeatOne;
        this.snapshot = this.makeSnapshot();
        onSongFilesChanged(() => this.syncNeighbours());
        // Set at start: the mode is applied asynchronously, and the first play must already use it.
        void setAudioModeAsync({
            playsInSilentMode: true,
            shouldPlayInBackground: true,
            // Persistent: other players treat this as music taking over, not a short interruption to resume after.
            interruptionMode: "doNotMixPersistent",
        });
    }

    // ---------- Native player ----------

    private native(): AudioPlaylist {
        if (!this.playlist) {
            const playlist = createAudioPlaylist({
                sources: [],
                updateInterval: 500,
                loop: this.nativeLoop(),
            });
            playlist.addListener("playlistStatusUpdate", status => {
                // Events of a player already replaced can still arrive.
                if (playlist !== this.playlist) return;
                const failed = !!(status as { error?: unknown }).error;
                if (failed) this.broken = true;
                this.onStatus(status);
                if (failed && this.wantsPlaying && !this.loading) this.replaceNative();
            });
            playlist.setActiveForLockScreen(true, undefined, {
                showNextTrack: true,
                showPreviousTrack: true,
            });
            this.playlist = playlist;
        }
        return this.playlist;
    }

    /**
     * Asks the native player to play, and checks a moment later that it
     * did. In a long-running app the native player can stop responding:
     * every call is accepted, but it sits at 0:00 "buffering" for good, and
     * only a new player recovers. This makes that new player.
     */
    private playNative(): void {
        this.playlist?.play();
        if (this.stallTimer) clearTimeout(this.stallTimer);
        this.stallTimer = setTimeout(() => {
            this.stallTimer = null;
            this.checkStalled();
        }, STALL_MS);
    }

    private checkStalled(): void {
        const track = this.queue.getCurrentTrack();
        if (!this.playlist || !track || !this.wantsPlaying || this.loading) return;
        const status = this.statusTrackId === track.id ? this.nativeStatus : null;
        if (!this.broken && status && !status.isBuffering) return;
        this.replaceNative();
    }

    /** Plays the current song on in a new native player, or gives up on it if that was tried already. */
    private replaceNative(): void {
        const track = this.queue.getCurrentTrack();
        if (!track) return;
        const status = this.statusTrackId === track.id ? this.nativeStatus : null;

        if (this.rebuiltFor === track.id) {
            // A new player didn't start it either: it's the song, not the player.
            this.rebuiltFor = null;
            this.wantsPlaying = false;
            this.pendingPlaying = null;
            notify(`Couldn't play “${track.title}”.`);
            this.emit();
            return;
        }

        console.warn(`The player ${this.broken ? "failed on" : "didn't start"} "${track.title}" (${track.id}); making a new one.`);
        this.rebuiltFor = track.id;
        const position = status?.currentTime ?? this.pendingPosition ?? 0;
        this.disposeNative();
        void this.loadCurrent(true, position);
    }

    /** Lets go of the native player; the next `native()` makes a new one. */
    private disposeNative(): void {
        const playlist = this.playlist;
        this.playlist = null;
        this.broken = false;
        this.windowIds = [];
        this.nativeStatus = null;
        this.statusTrackId = null;
        if (!playlist) return;
        try {
            playlist.destroy();
            playlist.release();
        } catch (error) {
            console.warn("Couldn't release the old player:", error);
        }
    }

    private onStatus(status: AudioPlaylistStatus): void {
        // Calls on the playlist take effect at once, but its events arrive
        // later: an event sent before the last add/remove/skip describes a
        // window that's gone, and its index points at the wrong song. Only
        // events that match the playlist as it is now are used.
        const playlist = this.playlist;
        if (!playlist || this.loading) return;
        if (status.trackCount !== this.windowIds.length || status.currentIndex !== playlist.currentIndex) return;

        const before = this.nativeStatus;
        this.nativeStatus = status;
        this.statusAt = Date.now();

        // Timers can lag with the screen off; status events keep coming while playing.
        if (this.sleep.kind === "at" && this.statusAt >= this.sleep.endsAt) {
            this.sleepNow();
            return;
        }

        const playingId = this.windowIds[status.currentIndex];
        this.statusTrackId = playingId ?? null;
        const current = this.queue.getCurrentTrack();

        if (playingId && playingId === current?.id) {
            if (this.pendingPlaying === status.playing) this.pendingPlaying = null;
            if (status.playing && !status.isBuffering) this.rebuiltFor = null;
            if (this.pendingPosition !== null && Math.abs(status.currentTime - this.pendingPosition) < 1) this.pendingPosition = null;
        }

        if (playingId && current && playingId !== current.id) {
            // The native side moved on: the song ended, or the lock screen's buttons.
            if (playingId === this.peekNext()?.id) {
                this.queue.next();
                this.afterTrackChange();
            } else if (playingId === this.peekPrevious()?.id) {
                this.queue.previous();
                this.afterTrackChange();
            } else {
                // Out of step with the queue: play the queue's song.
                void this.loadCurrent(this.wantsPlaying);
                return;
            }
        } else if (
            before?.playing &&
            !status.playing &&
            this.wantsPlaying &&
            before.currentIndex === status.currentIndex &&
            status.duration > 0 &&
            status.currentTime >= status.duration - 0.5 &&
            status.currentIndex === this.windowIds.length - 1
        ) {
            if (this.sleep.kind === "endOfSong") {
                // The sleep timer kept the next song out of the window: stop there.
                this.setSleep({ kind: "off" });
                this.wantsPlaying = false;
                if (this.queue.next()) void this.loadCurrent(false);
                else this.emit();
                return;
            }
            // The last song in the window ended before the next was ready.
            void this.next();
            return;
        }

        this.emit();
    }

    // ---------- What's around the current song ----------

    /** What `next()` would play, or null at the end of the queue. */
    peekNext(): Track | null {
        const priority = this.queue.getPriorityEntries();
        if (priority.length > 0) return priority[0].track;
        const tracks = this.queue.getTracks();
        const index = this.queue.getCurrentIndex();
        if (index + 1 < tracks.length) return tracks[index + 1];
        return this.queue.isLooping() && tracks.length > 0 ? tracks[0] : null;
    }

    /** What `previous()` would go back to, or null at the start of the queue. */
    peekPrevious(): Track | null {
        if (this.queue.isPlayingFromPriority()) return this.queue.getMainTrack();
        const tracks = this.queue.getTracks();
        const index = this.queue.getCurrentIndex();
        if (index > 0) return tracks[index - 1];
        return this.queue.isLooping() && tracks.length > 1 ? tracks[tracks.length - 1] : null;
    }

    /**
     * Brings the native window in line with the queue around the current
     * song, without touching the song that's playing. Neighbours join only
     * once their files are on the phone.
     */
    private syncNeighbours(): void {
        const playlist = this.playlist;
        const current = this.queue.getCurrentTrack();
        if (!playlist || !current) return;

        let at = this.windowIds.indexOf(current.id);
        if (at < 0) return;

        // With "stop after this song", nothing follows it, so playback ends there.
        const next = this.sleep.kind === "endOfSong" ? null : this.peekNext();
        const previous = this.peekPrevious();
        const nextUri = next && next.id !== current.id ? localSong(next) : null;
        const previousUri = previous && previous.id !== current.id ? localSong(previous) : null;

        // After the current song: exactly the next one.
        const keepNext = nextUri !== null && this.windowIds[at + 1] === next!.id && this.windowUris.get(next!.id) === nextUri;
        for (let i = this.windowIds.length - 1; i > at + (keepNext ? 1 : 0); i--) {
            playlist.remove(i);
            this.windowIds.splice(i, 1);
        }
        if (nextUri && !keepNext) {
            playlist.add({ uri: nextUri, name: next!.title });
            this.windowIds.push(next!.id);
            this.windowUris.set(next!.id, nextUri);
        }

        // Before it: exactly the previous one.
        const keepPrevious =
            previousUri !== null &&
            at > 0 &&
            this.windowIds[at - 1] === previous!.id &&
            this.windowUris.get(previous!.id) === previousUri;
        const removeBefore = keepPrevious ? at - 1 : at;
        for (let i = removeBefore - 1; i >= 0; i--) {
            playlist.remove(i);
            this.windowIds.splice(i, 1);
        }
        at = this.windowIds.indexOf(current.id);
        if (previousUri && !keepPrevious && at === 0) {
            playlist.insert({ uri: previousUri, name: previous!.title }, 0);
            this.windowIds.unshift(previous!.id);
            this.windowUris.set(previous!.id, previousUri);
        }
    }

    /** Fetches the neighbours, then adds them to the window. */
    private prefetch(): void {
        const token = this.loadToken;
        const wanted = [this.peekNext(), this.peekPrevious()].filter((track): track is Track => track !== null);
        // Measured before they play (volume normalization), the ones here now right away.
        measureSoon(wanted);

        for (const track of wanted) {
            if (localSong(track)) continue;
            void ensureSong(track, { ahead: true })
                .then(() => {
                    measureSoon([track]);
                    if (token === this.loadToken) this.syncNeighbours();
                })
                .catch(() => {
                    // Offline: the song is skipped when reached.
                });
        }
        this.syncNeighbours();
    }

    /**
     * Drops a song still being fetched (its `loadCurrent` sees the new token
     * and stops). It no longer counts as loading: left on, the spinner would
     * stay and the native player's events would go unheard.
     */
    private cancelLoad(): void {
        this.loadToken++;
        this.loading = false;
    }

    private afterTrackChange(): void {
        this.pendingPosition = null;
        this.cancelLoad();
        this.prefetch();
        void this.updateLockScreen();
        this.saveSoon();
    }

    private async updateLockScreen(): Promise<void> {
        const track = this.queue.getCurrentTrack();
        const playlist = this.playlist;
        if (!track || !playlist) return;

        const metadata = {
            title: track.title,
            artist: track.artist,
            albumTitle: track.album,
        };
        playlist.updateLockScreenMetadata(metadata);

        const cover = await ensureCover(track.id);
        if (cover && this.queue.getCurrentTrack()?.id === track.id) {
            playlist.updateLockScreenMetadata({ ...metadata, artworkUrl: cover });
        }
    }

    /**
     * Loads the queue's current song into a fresh window and (with
     * `autoplay`) plays it. Songs that can't be fetched are skipped.
     */
    private async loadCurrent(autoplay: boolean, startAt = 0, skipped = 0): Promise<void> {
        const track = this.queue.getCurrentTrack();
        const token = ++this.loadToken;

        if (!track) {
            this.playlist?.clear();
            this.windowIds = [];
            this.loading = false;
            this.emit();
            return;
        }

        this.loading = true;
        this.wantsPlaying = autoplay;
        this.pendingPlaying = null;
        this.emit();

        let uri: string;
        try {
            uri = await ensureSong(track);
        } catch (error) {
            console.warn(`Couldn't fetch "${track.title}" (${track.id}):`, error);
            if (token !== this.loadToken) return;
            const total = this.queue.getTracks().length + this.queue.getPriorityEntries().length;
            if (skipped < total && this.queue.next()) {
                return this.loadCurrent(autoplay, 0, skipped + 1);
            }
            this.loading = false;
            this.wantsPlaying = false;
            notify(`Couldn't play “${track.title}”: it isn't on this phone and the server can't be reached.`);
            this.emit();
            return;
        }
        if (token !== this.loadToken) return;

        // With volume normalization on, measured first so it starts at its level.
        uri = await readyToPlay(track, uri);
        if (token !== this.loadToken) return;

        if (skipped > 0)
            notify(skipped === 1 ? "Skipped a song that isn't on this phone." : `Skipped ${skipped} songs that aren't on this phone.`);

        if (this.broken) this.disposeNative();
        const playlist = this.native();
        playlist.clear();
        playlist.add({ uri, name: track.title });
        this.windowIds = [track.id];
        this.windowUris = new Map([[track.id, uri]]);
        this.nativeStatus = null;
        this.statusTrackId = null;
        this.pendingPosition = null;
        playlist.skipTo(0);
        if (startAt > 0) await playlist.seekTo(startAt);
        if (autoplay) this.playNative();
        this.expect(autoplay ? true : null, startAt > 0 ? startAt : null);

        this.loading = false;
        this.prefetch();
        void this.updateLockScreen();
        this.saveSoon();
        this.emit();
    }

    // ---------- Controls ----------

    async playSource(source: PlaybackSource | null, tracks: Track[], index: number): Promise<void> {
        this.queue.setMain(tracks, index, source);
        await this.loadCurrent(true);
    }

    /**
     * Takes over another device's queue ("Play here"), exactly as it was
     * (order, shuffle and queued songs), and plays on from `position`.
     */
    async takeOver(rebuilt: RebuiltQueue, position: number): Promise<void> {
        this.queue.restore(
            rebuilt.tracks,
            rebuilt.mainIndex,
            rebuilt.source,
            rebuilt.priority,
            rebuilt.current,
            rebuilt.shuffleEnabled,
            rebuilt.shuffleOrder,
            rebuilt.recipe,
        );
        updateSettings({ shuffle: rebuilt.shuffleEnabled });
        this.saveSoon();
        await this.loadCurrent(true, position > 1 ? position : 0);
    }

    async playShuffled(source: PlaybackSource | null, tracks: Track[]): Promise<void> {
        this.setShuffle(true);
        await this.playSource(source, tracks, Math.floor(Math.random() * tracks.length));
    }

    play(): void {
        if (!this.queue.getCurrentTrack()) return;
        if (!this.playlist || this.windowIds.length === 0) {
            void this.loadCurrent(true, this.restorePosition);
            this.restorePosition = 0;
            return;
        }
        if (this.broken) {
            void this.loadCurrent(true, this.snapshot.position);
            return;
        }
        this.wantsPlaying = true;
        this.expect(true);
        this.playNative();
        this.emit();
    }

    pause(): void {
        this.wantsPlaying = false;
        if (this.playlist && this.snapshot.playing && this.statusTrackId === this.queue.getCurrentTrack()?.id) {
            // Show where the sound stopped, not the last tick.
            this.expect(false, this.playlist.currentTime);
        } else {
            this.expect(false);
        }
        this.playlist?.pause();
        this.emit();
    }

    /**
     * Shows what was asked for at once; the native player's events confirm
     * it a moment later (or, if they never do, it stops being shown).
     */
    private expect(playing: boolean | null, position: number | null = this.pendingPosition): void {
        if (playing !== null) this.pendingPlaying = playing;
        this.pendingPosition = position;
        if (this.pendingTimer) clearTimeout(this.pendingTimer);
        this.pendingTimer = setTimeout(() => {
            this.pendingTimer = null;
            if (this.pendingPlaying === null && this.pendingPosition === null) return;
            this.pendingPlaying = null;
            this.pendingPosition = null;
            this.emit();
        }, PENDING_MS);
    }

    toggle(): void {
        if (this.snapshot.playing || (this.loading && this.wantsPlaying)) this.pause();
        else this.play();
    }

    async next(): Promise<void> {
        if (!this.queue.next()) {
            this.pause();
            return;
        }
        await this.moveTo();
    }

    /** Back a song; with `restart` (the default), first back to this song's start. */
    async previous({ restart = true }: { restart?: boolean } = {}): Promise<void> {
        if (restart && (this.nativeStatus?.currentTime ?? 0) > RESTART_THRESHOLD_SECONDS) {
            await this.seek(0);
            return;
        }
        if (!this.queue.previous()) {
            await this.seek(0);
            return;
        }
        await this.moveTo();
    }

    /** Plays the queue's (new) current song: within the window if it's there. */
    private async moveTo(): Promise<void> {
        const current = this.queue.getCurrentTrack();
        const at = current ? this.windowIds.indexOf(current.id) : -1;

        if (this.playlist && at >= 0 && !this.broken) {
            this.playlist.skipTo(at);
            this.wantsPlaying = true;
            this.expect(true, null);
            this.playNative();
            this.afterTrackChange();
            this.emit();
        } else {
            await this.loadCurrent(true);
        }
    }

    async select(index: number): Promise<void> {
        if (this.queue.select(index)) await this.moveTo();
    }

    async playQueued(entryId: string): Promise<void> {
        if (this.queue.playFromPriority(entryId)) await this.moveTo();
    }

    async seek(seconds: number): Promise<void> {
        const to = Math.max(0, seconds);
        if (this.playlist && this.windowIds.length > 0) {
            this.expect(null, to);
            this.emit();
        }
        await this.playlist?.seekTo(to);
        this.emit();
    }

    enqueue(track: Track): void {
        this.queue.enqueue(track);
        this.queueChanged();
        notify("Added to the queue");
    }

    enqueueNext(track: Track): void {
        this.queue.enqueueNext(track);
        this.queueChanged();
        notify("Plays next");
    }

    removeQueued(entryId: string): void {
        if (this.queue.removeFromPriority(entryId)) this.queueChanged();
    }

    moveQueued(entryId: string, toIndex: number): void {
        if (this.queue.movePriority(entryId, toIndex)) this.queueChanged();
    }

    /** Moves an upcoming song of the source (positions among the upcoming songs). */
    moveUpcoming(from: number, to: number): void {
        if (this.queue.moveUpcoming(from, to)) this.queueChanged();
    }

    /** Takes an upcoming song of the source (an index into the playing order) into the queued songs at `position`. */
    queueUpcoming(index: number, position: number): void {
        const track = this.queue.getTracks()[index];
        if (!track || !this.queue.removeUpcoming(index)) return;
        this.queue.insertPriority(track, position);
        this.queueChanged();
    }

    /** Takes an upcoming song of the source out of the queue. */
    removeUpcoming(index: number): void {
        if (this.queue.removeUpcoming(index)) this.queueChanged();
    }

    setShuffle(enabled: boolean): void {
        this.queue.setShuffle(enabled);
        updateSettings({ shuffle: enabled });
        this.queueChanged();
    }

    /** Off → whole queue → this song → off: the repeat button. */
    cycleRepeat(): void {
        if (this.repeatOne) {
            this.repeatOne = false;
            this.setLooping(false);
        } else if (this.queue.isLooping()) {
            this.repeatOne = true;
            this.queueChanged();
        } else {
            this.setLooping(true);
        }
        updateSettings({ repeatOne: this.repeatOne });
        if (this.playlist) this.playlist.loop = this.nativeLoop();
    }

    private nativeLoop(): "none" | "single" {
        return this.repeatOne && this.sleep.kind !== "endOfSong" ? "single" : "none";
    }

    // ---------- Sleep timer ----------

    /** Pauses at a time, or once the current song ends; "off" cancels. */
    setSleep(timer: SleepTimer): void {
        if (this.sleepTimer) clearTimeout(this.sleepTimer);
        this.sleepTimer = null;
        this.sleep = timer;
        if (timer.kind === "at") {
            this.sleepTimer = setTimeout(() => this.sleepNow(), Math.max(0, timer.endsAt - Date.now()));
        }
        if (this.playlist) this.playlist.loop = this.nativeLoop();
        // "End of song" drops the next song from the window; "off" brings it back.
        this.prefetch();
        this.emit();
    }

    private sleepNow(): void {
        if (this.sleep.kind !== "at") return;
        this.setSleep({ kind: "off" });
        this.pause();
    }

    setLooping(looping: boolean): void {
        this.queue.setLooping(looping);
        updateSettings({ looping });
        this.queueChanged();
    }

    private queueChanged(): void {
        // Show the change first; fetching and lining up the neighbours can wait.
        this.emit();
        this.prefetch();
        this.saveSoon();
    }

    /**
     * Takes a song out of the queue everywhere (it was deleted). If it's the
     * current song, the next one takes its place: playing if it was.
     */
    removeTrack(trackId: string): void {
        const wasCurrent = this.queue.getCurrentTrack()?.id === trackId;
        const { removed, next } = this.queue.removeTrack(trackId);
        if (!removed) return;
        if (!wasCurrent) {
            this.queueChanged();
            return;
        }
        if (next) {
            void this.loadCurrent(this.wantsPlaying);
        } else {
            this.cancelLoad();
            this.playlist?.clear();
            this.windowIds = [];
            this.nativeStatus = null;
            this.statusTrackId = null;
            this.pendingPlaying = null;
            this.pendingPosition = null;
            this.wantsPlaying = false;
            this.emit();
        }
        this.saveSoon();
    }

    /** Stops and empties the queue (after signing out). */
    reset(): void {
        this.cancelLoad();
        this.queue.setMain([], 0, null);
        this.playlist?.clear();
        this.windowIds = [];
        this.nativeStatus = null;
        this.statusTrackId = null;
        this.pendingPlaying = null;
        this.pendingPosition = null;
        this.wantsPlaying = false;
        writeJson(SAVE_KEY, null);
        this.emit();
    }

    // ---------- Saving and restoring ----------

    private restorePosition = 0;

    private saveSoon(): void {
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.save();
        }, SAVE_DELAY_MS);
    }

    save(): void {
        const queue = this.queue;
        const original = queue.getOriginalTracks();
        const saved: SavedPlayback = {
            trackIds: original.map(track => track.id),
            index: queue.getCurrentIndex(),
            source: queue.getSource(),
            shuffleOrder: queue.getShuffleOrder(),
            shuffleRecipe: queue.getShuffleRecipe(),
            priorityIds: queue.getPriorityEntries().map(entry => entry.track.id),
            currentPriorityId: queue.getPriorityCurrent()?.track.id ?? null,
            position: this.nativeStatus?.currentTime ?? this.restorePosition,
        };
        writeJson(SAVE_KEY, saved);
    }

    /** Restores the last queue (paused), once the library is known. */
    restore(byId: Map<string, Track>): void {
        if (this.queue.getCurrentTrack()) return;
        const saved = readJson<SavedPlayback | null>(SAVE_KEY, null);
        if (!saved || saved.trackIds.length === 0) return;

        // Only if every saved song is still there: the saved order relies on it.
        const tracks = saved.trackIds.map(id => byId.get(id));
        if (tracks.some(track => !track)) return;

        const find = (id: string) => byId.get(id) ?? null;
        const recipe = isShuffleRecipe(saved.shuffleRecipe) ? saved.shuffleRecipe : null;
        this.queue.restore(
            tracks as Track[],
            saved.index,
            saved.source,
            saved.priorityIds.map(find).filter((t): t is Track => t !== null),
            saved.currentPriorityId ? find(saved.currentPriorityId) : null,
            settings().shuffle,
            saved.shuffleOrder,
            recipe ? dropFromRecipe(recipe, id => !byId.has(id)) : null,
        );
        this.restorePosition = saved.position;
        this.emit();
    }

    // ---------- Observing ----------

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    getSnapshot = (): PlayerSnapshot => this.snapshot;

    private makeSnapshot(): PlayerSnapshot {
        const track = this.queue.getCurrentTrack();
        const status = this.nativeStatus;
        // Only a status about this very song: right after a skip the last one is still the old song's.
        const current = track !== null && status !== null && this.statusTrackId === track.id ? status : null;
        const playing = this.pendingPlaying ?? current?.playing ?? false;

        let position: number;
        let positionAt = Date.now();
        if (this.pendingPosition !== null) position = this.pendingPosition;
        else if (current) {
            position = current.currentTime;
            // A paused status stays true; a playing one was true when it arrived.
            if (current.playing) positionAt = this.statusAt;
        } else position = this.restorePosition;

        return {
            track,
            playing,
            loading: this.loading,
            position,
            positionAt,
            duration: current && current.duration > 0 ? current.duration : (track?.duration ?? 0),
            queueVersion: this.queue.getVersion(),
            next: this.peekNext(),
            previous: this.peekPrevious(),
            shuffle: this.queue.isShuffled() || settings().shuffle,
            looping: this.queue.isLooping(),
            repeatOne: this.repeatOne,
            sleep: this.sleep,
            source: this.queue.getSource(),
        };
    }

    private emit(): void {
        this.snapshot = this.makeSnapshot();
        this.listeners.forEach(listener => listener());
    }

    // ---------- SyncedPlayer (sharing playback with other devices) ----------

    status(): {
        trackId: string | null;
        playing: boolean;
        position: number;
        duration: number;
    } {
        const { track, playing, position, duration } = this.snapshot;
        return { trackId: track?.id ?? null, playing, position, duration };
    }

    report(): PlaybackReport {
        const { track, playing, position, positionAt, duration } = this.snapshot;
        return {
            trackId: track?.id ?? null,
            playing,
            position,
            positionAt,
            duration,
            queue: reportQueue(this.queue),
        };
    }

    queueVersion(): number {
        return this.queue.getVersion();
    }
}

export const player = new PlayerController();
