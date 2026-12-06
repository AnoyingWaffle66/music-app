import type { AudioPlaylistStatus } from "expo-audio";

type Source = { uri: string; name?: string };

/**
 * expo-audio's `AudioPlaylist`, in memory: calls change it at once, as on the
 * phone, and the test sends the status events the native side would.
 */
export class FakePlaylist {
    static all: FakePlaylist[] = [];
    static failRelease = false;
    sources: Source[] = [];
    currentIndex = 0;
    currentTime = 0;
    loop: string;
    playing = false;
    destroyed = false;
    lockScreen: unknown[] = [];
    metadata: Record<string, unknown>[] = [];
    calls: string[] = [];
    private listener: ((status: AudioPlaylistStatus) => void) | null = null;

    constructor(options: { loop: string }) {
        this.loop = options.loop;
        FakePlaylist.all.push(this);
    }

    static get last(): FakePlaylist {
        return FakePlaylist.all[FakePlaylist.all.length - 1];
    }

    addListener(_event: string, listener: (status: AudioPlaylistStatus) => void) {
        this.listener = listener;
        return { remove() {} };
    }
    setActiveForLockScreen(...args: unknown[]) {
        this.lockScreen = args;
    }
    updateLockScreenMetadata(metadata: Record<string, unknown>) {
        this.metadata.push(metadata);
    }
    add(source: Source) {
        this.sources.push(source);
    }
    insert(source: Source, index: number) {
        this.sources.splice(index, 0, source);
        if (index <= this.currentIndex && this.sources.length > 1) this.currentIndex++;
    }
    remove(index: number) {
        this.sources.splice(index, 1);
        if (index < this.currentIndex) this.currentIndex--;
    }
    clear() {
        this.sources = [];
        this.currentIndex = 0;
    }
    skipTo(index: number) {
        this.currentIndex = index;
        this.calls.push(`skipTo ${index}`);
    }
    play() {
        this.playing = true;
        this.calls.push("play");
    }
    pause() {
        this.playing = false;
        this.calls.push("pause");
    }
    async seekTo(seconds: number) {
        this.currentTime = seconds;
        this.calls.push(`seek ${seconds}`);
    }
    destroy() {
        this.destroyed = true;
    }
    release() {
        if (FakePlaylist.failRelease) throw new Error("already released");
    }

    /** The uris in the window, in order. */
    get uris(): string[] {
        return this.sources.map(s => s.uri);
    }

    /** Sends a status event describing the playlist as it is now, with `fields` on top. */
    status(fields: Partial<AudioPlaylistStatus> = {}) {
        this.listener?.({
            id: "p",
            currentIndex: this.currentIndex,
            trackCount: this.sources.length,
            playing: this.playing,
            isBuffering: false,
            currentTime: this.currentTime,
            duration: 200,
            ...fields,
        } as AudioPlaylistStatus);
    }
}

export const expoAudioMock = {
    createAudioPlaylist: (options: { loop: string }) => new FakePlaylist(options),
    setAudioModeAsync: jest.fn(async () => {}),
};
