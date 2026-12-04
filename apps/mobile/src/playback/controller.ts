import {
    createAudioPlaylist,
    setAudioModeAsync,
    type AudioPlaylist,
    type AudioPlaylistLoopMode,
    type AudioPlaylistStatus,
} from "expo-audio";
import type { PlaybackReport } from "@music/api-client";
import { PlaybackQueue } from "@music/queue";
import type { PlaybackSource, Track } from "@music/shared-types";
import type { SyncedPlayer } from "@music/sync";
import { readJson, writeJson } from "../platform/storage";
import { settings, updateSettings } from "../settings";
import { notify } from "../ui/toast-store";
import { ensureCover } from "./covers";
import { ensureSong, localSong } from "./song-cache";

/**
 * PlaybackQueue defines the order. Expo's playlist holds the ready portion
 * of that queue and advances through its files on the native audio thread.
 */

const RESTART_THRESHOLD_SECONDS = 3;
const SAVE_KEY = "music-playback";
const SAVE_DELAY_MS = 2000;
const PREFETCH_COUNT = 2;
/** How long a tap's result is shown before the native player confirms it (or not). */
const PENDING_MS = 1500;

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
    priorityIds: string[];
    currentPriorityId: string | null;
    position: number;
}

interface PlaylistEntry {
    track: Track;
    uri: string;
}

export class PlayerController implements SyncedPlayer {
    readonly queue = new PlaybackQueue();
    private playlist: AudioPlaylist | null = null;
    private entries: PlaylistEntry[] = [];
    private playlistIndex = 0;
    private listeners = new Set<() => void>();
    private snapshot: PlayerSnapshot;
    private nativeStatus: AudioPlaylistStatus | null = null;
    /** The song `nativeStatus` describes. */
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

    constructor() {
        const { shuffle, looping, repeatOne } = settings();
        this.queue.setShuffle(shuffle);
        this.queue.setLooping(looping);
        this.repeatOne = repeatOne;
        this.snapshot = this.makeSnapshot();
        // Set at start: the mode is applied asynchronously, and the first play must already use it.
        void setAudioModeAsync({
            playsInSilentMode: true,
            shouldPlayInBackground: true,
            // Persistent: other players treat this as music taking over, not a short interruption to resume after.
            interruptionMode: "doNotMixPersistent",
        });
    }

    // ---------- Native player ----------

    private onStatus(status: AudioPlaylistStatus): void {
        // Native events can arrive after a queue edit or a new load.
        const playlist = this.playlist;
        if (!playlist || this.loading || status.id !== playlist.id) return;
        // A download can append an item after the old last item already ended.
        const finished = status.didJustFinish && status.loop === "none" && !playlist.playing &&
            status.currentIndex === this.playlistIndex && status.currentIndex === status.trackCount - 1;
        if (!finished && (status.trackCount !== this.entries.length || status.currentIndex !== playlist.currentIndex)) return;

        const before = this.nativeStatus;
        this.nativeStatus = status;
        this.statusAt = Date.now();

        // Timers can lag with the screen off; status events keep coming while playing.
        if (this.sleep.kind === "at" && this.statusAt >= this.sleep.endsAt) {
            this.sleepNow();
            return;
        }

        const playingId = this.entries[status.currentIndex]?.track.id;
        this.statusTrackId = playingId ?? null;

        if (playingId && status.currentIndex !== this.playlistIndex) {
            if (!this.followNativeIndex(status.currentIndex, playlist.loop === "all")) {
                void this.loadCurrent(this.wantsPlaying);
                return;
            }
            this.afterTrackChange();
        } else if (
            this.wantsPlaying && (finished || (
                playlist.loop === "none" &&
                !status.playing && !playlist.playing &&
                before?.playing &&
                before.currentIndex === status.currentIndex &&
                status.duration > 0 &&
                status.currentTime >= status.duration - 0.5 &&
                status.currentIndex === this.entries.length - 1
            ))
        ) {
            if (this.sleep.kind === "endOfSong") {
                this.wantsPlaying = false;
                this.sleep = { kind: "off" };
                if (this.queue.next()) void this.loadCurrent(false);
                else this.emit();
                return;
            }
            // The playlist reached the end of the queue or an unavailable file.
            void this.next();
            return;
        }

        if (playingId && playingId === this.queue.getCurrentTrack()?.id) {
            if (this.pendingPlaying === status.playing) this.pendingPlaying = null;
            if (this.pendingPosition !== null && Math.abs(status.currentTime - this.pendingPosition) < 1) this.pendingPosition = null;
        }

        this.emit();
    }

    /** Reflect native transitions in the app queue, including repeated track ids. */
    private followNativeIndex(index: number, looping: boolean): boolean {
        const previousIndex = this.playlistIndex;
        const last = this.entries.length - 1;
        const wrappedForward = looping && previousIndex === last && index === 0;
        const wrappedBackward = looping && previousIndex === 0 && index === last;
        const forward = wrappedForward || (index > previousIndex && !wrappedBackward);
        const steps = wrappedForward || wrappedBackward ? 1 : Math.abs(index - previousIndex);

        for (let step = 1; step <= steps; step++) {
            const slot = steps === 1 ? index : previousIndex + (forward ? step : -step);
            const track = forward ? this.queue.next() : this.queue.previous();
            if (!track || track.id !== this.entries[slot]?.track.id) return false;
        }
        this.playlistIndex = index;
        return true;
    }

    // ---------- What's around the current song ----------

    /** What `next()` would play, or null at the end of the queue. */
    peekNext(): Track | null {
        return this.queue.peekNext();
    }

    /** What `previous()` would go back to, or null at the start of the queue. */
    peekPrevious(): Track | null {
        if (this.queue.isPlayingFromPriority()) return this.queue.getMainTrack();
        const tracks = this.queue.getTracks();
        const index = this.queue.getCurrentIndex();
        if (index > 0) return tracks[index - 1];
        return this.queue.isLooping() && tracks.length > 1 ? tracks[tracks.length - 1] : null;
    }

    /** The order after the current item and whether Expo can loop the whole playlist. */
    private upcoming(): { tracks: Track[]; loopAll: boolean } {
        if (this.sleep.kind === "endOfSong") return { tracks: [], loopAll: false };

        const main = this.queue.getTracks();
        const index = this.queue.getCurrentIndex();
        const priority = this.queue.getPriorityEntries();
        const loopAll = this.queue.isLooping() && priority.length === 0 &&
            !this.queue.isPlayingFromPriority() && this.playlistIndex === index &&
            this.entries.slice(0, index + 1).every((entry, slot) => entry.track.id === main[slot]?.id);

        // A playlist with a different prefix can still play through the wrap in queue order.
        return {
            tracks: [
                ...priority.map(entry => entry.track),
                ...main.slice(index + 1),
                ...(this.queue.isLooping() && !loopAll ? main.slice(0, index + 1) : []),
            ],
            loopAll,
        };
    }

    private playlistLoop(loopAll: boolean): AudioPlaylistLoopMode {
        if (this.sleep.kind === "endOfSong") return "none";
        if (this.repeatOne) return "single";
        return loopAll ? "all" : "none";
    }

    /** Extends or edits the upcoming suffix. Expo retains its current item and played prefix. */
    private syncPlaylist(): void {
        const playlist = this.playlist;
        if (!playlist || this.loading || playlist.currentIndex !== this.playlistIndex) return;

        const { tracks, loopAll } = this.upcoming();
        const start = this.playlistIndex + 1;
        let keep = 0;
        while (keep < tracks.length) {
            const entry = this.entries[start + keep];
            const track = tracks[keep];
            if (!entry || entry.track.id !== track.id) break;
            if (keep < PREFETCH_COUNT && entry.uri !== localSong(track)) break;
            keep++;
        }

        for (let index = this.entries.length - 1; index >= start + keep; index--) {
            playlist.remove(index);
            this.entries.pop();
        }

        const ready = this.readyEntries(tracks, keep);
        for (const entry of ready) {
            playlist.add({ uri: entry.uri, name: entry.track.title });
            this.entries.push(entry);
        }
        const loop = this.playlistLoop(loopAll && keep + ready.length === tracks.length);
        if (playlist.loop !== loop) playlist.loop = loop;
    }

    private readyEntries(tracks: Track[], start = 0): PlaylistEntry[] {
        const entries: PlaylistEntry[] = [];
        for (let index = start; index < tracks.length; index++) {
            const track = tracks[index];
            const uri = localSong(track);
            if (!uri) break;
            entries.push({ track, uri });
        }
        return entries;
    }

    /** Downloads the next few server files so Expo can queue them before they play. */
    private prefetch(): void {
        this.syncPlaylist();
        if (this.loading) return;

        const token = this.loadToken;
        for (const track of this.upcoming().tracks.slice(0, PREFETCH_COUNT)) {
            if (localSong(track)) continue;
            void ensureSong(track)
                .then(() => {
                    if (token === this.loadToken) this.syncPlaylist();
                })
                .catch(() => {
                    // Offline: the song is skipped when reached.
                });
        }
    }

    private afterTrackChange(): void {
        this.pendingPosition = null;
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
        if (cover && this.playlist === playlist && this.queue.getCurrentTrack()?.id === track.id) {
            playlist.updateLockScreenMetadata({ ...metadata, artworkUrl: cover });
        }
    }

    /**
     * Starts a native playlist at the selected song, with its ready neighbours
     * in queue order. Songs that can't be fetched are skipped.
     */
    private async loadCurrent(autoplay: boolean, startAt = 0, skipped = 0): Promise<void> {
        const track = this.queue.getCurrentTrack();
        const token = ++this.loadToken;

        if (!track) {
            this.disposePlaylist();
            this.loading = false;
            this.emit();
            return;
        }

        this.loading = true;
        this.wantsPlaying = autoplay;
        this.pendingPlaying = null;
        this.playlist?.pause();
        this.emit();

        let uri: string;
        try {
            uri = await ensureSong(track);
        } catch (error) {
            console.warn(`Couldn't fetch "${track.title}" (${track.id}):`, error);
            if (token !== this.loadToken) return;
            const total = this.queue.getTracks().length + this.queue.getPriorityEntries().length;
            if (skipped < total && this.queue.next()) {
                return this.loadCurrent(this.wantsPlaying, 0, skipped + 1);
            }
            this.loading = false;
            this.wantsPlaying = false;
            this.disposePlaylist();
            notify(`Couldn't play “${track.title}”: it isn't on this phone and the server can't be reached.`);
            this.emit();
            return;
        }
        if (token !== this.loadToken) return;

        if (skipped > 0)
            notify(skipped === 1 ? "Skipped a song that isn't on this phone." : `Skipped ${skipped} songs that aren't on this phone.`);

        const playlist = this.createPlaylist(track, uri);
        this.nativeStatus = null;
        this.statusTrackId = null;
        this.pendingPosition = null;
        if (startAt > 0) {
            await playlist.seekTo(startAt);
            if (token !== this.loadToken) return;
        }

        this.loading = false;
        this.prefetch();
        if (this.wantsPlaying) playlist.play();
        this.expect(this.wantsPlaying ? true : null, startAt > 0 ? startAt : null);
        void this.updateLockScreen();
        this.saveSoon();
        this.emit();
    }

    private createPlaylist(track: Track, uri: string): AudioPlaylist {
        this.disposePlaylist();

        // Keep the playable prefix for Expo's Previous control and full-queue repeat.
        const index = this.queue.getCurrentIndex();
        const prefixEnd = Math.max(0, index + (this.queue.isPlayingFromPriority() ? 1 : 0));
        const before = this.queue.getTracks().slice(0, prefixEnd);
        const prefix = this.readyEntries(before.reverse()).reverse();
        this.playlistIndex = prefix.length;
        this.entries = [...prefix, { track, uri }];

        const { tracks, loopAll } = this.upcoming();
        const ready = this.readyEntries(tracks);
        this.entries = this.entries.concat(ready);
        const playlist = createAudioPlaylist({
            sources: this.entries.map(entry => ({ uri: entry.uri, name: entry.track.title })),
            updateInterval: 500,
            loop: this.playlistLoop(loopAll && ready.length === tracks.length),
        });
        this.playlist = playlist;
        if (this.playlistIndex > 0) playlist.skipTo(this.playlistIndex);
        playlist.addListener("playlistStatusUpdate", status => this.onStatus(status));
        playlist.setActiveForLockScreen(true, undefined, {
            showNextTrack: true,
            showPreviousTrack: true,
        });
        return playlist;
    }

    private disposePlaylist(): void {
        const playlist = this.playlist;
        this.playlist = null;
        this.entries = [];
        this.playlistIndex = 0;
        if (!playlist) return;
        playlist.pause();
        playlist.destroy();
        playlist.release();
    }

    // ---------- Controls ----------

    async playSource(source: PlaybackSource | null, tracks: Track[], index: number): Promise<void> {
        this.queue.setMain(tracks, index, source);
        await this.loadCurrent(true);
    }

    async playShuffled(source: PlaybackSource | null, tracks: Track[]): Promise<void> {
        this.setShuffle(true);
        await this.playSource(source, tracks, Math.floor(Math.random() * tracks.length));
    }

    play(): void {
        if (!this.queue.getCurrentTrack()) return;
        if (this.loading) {
            this.wantsPlaying = true;
            return;
        }
        if (!this.playlist || this.nativeStatus?.didJustFinish) {
            void this.loadCurrent(true, this.restorePosition);
            this.restorePosition = 0;
            return;
        }
        this.wantsPlaying = true;
        this.expect(true);
        this.playlist.play();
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
        await this.moveTo(1);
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
        await this.moveTo(-1);
    }

    /** Plays the selected song using its existing native slot when available. */
    private async moveTo(offset?: number): Promise<void> {
        const playlist = this.playlist;
        const current = this.queue.getCurrentTrack();
        const count = this.entries.length;
        const relative = this.playlistIndex + (offset ?? 0);
        const at = offset === undefined
            ? this.entries.findIndex(entry => entry.track.id === current?.id)
            : playlist?.loop === "all" && count > 0 ? (relative + count) % count : relative;

        const entry = this.entries[at];
        if (playlist && current && entry?.track.id === current.id && entry.uri === localSong(current)) {
            this.loadToken++;
            playlist.skipTo(at);
            this.playlistIndex = at;
            this.wantsPlaying = true;
            this.loading = false;
            this.nativeStatus = null;
            this.statusTrackId = null;
            playlist.play();
            this.afterTrackChange();
            this.expect(true, 0);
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
        if (this.playlist) {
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
        // "End of song" removes upcoming items so the playlist stops here.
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
            this.loadToken++;
            this.disposePlaylist();
            this.loading = false;
            this.nativeStatus = null;
            this.statusTrackId = null;
            this.wantsPlaying = false;
            this.emit();
        }
        this.saveSoon();
    }

    /** Stops and empties the queue (after signing out). */
    reset(): void {
        this.loadToken++;
        this.queue.setMain([], 0, null);
        this.disposePlaylist();
        this.loading = false;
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
        this.queue.restore(
            tracks as Track[],
            saved.index,
            saved.source,
            saved.priorityIds.map(find).filter((t): t is Track => t !== null),
            saved.currentPriorityId ? find(saved.currentPriorityId) : null,
            settings().shuffle,
            saved.shuffleOrder,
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
            queue: {
                source: this.queue.getSource(),
                trackIds: this.queue.getTracks().map(t => t.id),
                index: this.queue.getCurrentIndex(),
            },
        };
    }

    queueVersion(): number {
        return this.queue.getVersion();
    }
}

export const player = new PlayerController();
