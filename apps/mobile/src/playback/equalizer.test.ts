import type { Track } from "@music/shared-types";

const mockDownloads = new Map<string, Promise<string>>();
jest.mock("./song-cache", () => ({
    downloadingFile: (track: { id: string }) => mockDownloads.get(track.id) ?? null,
    songFilePlaces: (track: { id: string }) => [`file:///kept/${track.id}.m4a`, `file:///cache/${track.id}.m4a`],
}));
jest.mock("../library/library-store", () => {
    const { create } = jest.requireActual("zustand");
    return { useLibrary: create(() => ({ tracks: [] as unknown[] })) };
});

import { DEFAULT_AUDIO_EFFECTS } from "@music/shared-types";
import { act, renderHook } from "@testing-library/react-native";
import { core } from "../../test/fake-native";
import { useLibrary } from "../library/library-store";
import { settings, useSettings } from "../settings";
import { measureSoon, readyToPlay, setAudioEffects, startEqualizer, useLoudnessBacklog } from "./equalizer";

const track = (id: string): Track => ({ id, title: id, sourceId: "server", uri: `musicserver:${id}.mp3` });
const library = useLibrary as unknown as { setState: (state: { tracks: Track[] }) => void };
const normalize = (on: boolean) => useSettings.setState({ audioEffects: { ...settings().audioEffects, normalize: on } });

// The sends are throttled with module state: each test starts long after the last one.
let now = Date.UTC(2030, 0, 1);
let stops: (() => void)[] = [];

beforeEach(() => {
    jest.useFakeTimers({ now: (now += 60_000) });
    mockDownloads.clear();
    library.setState({ tracks: [] });
    useSettings.setState({ audioEffects: { ...DEFAULT_AUDIO_EFFECTS, bands: [...DEFAULT_AUDIO_EFFECTS.bands] } });
    for (const method of ["setAudioEffects", "songFile", "measureLoudness", "analyzeSoon", "analyzeLibrary"]) core.handle(method, () => null);
    core.handle("loudnessBacklog", () => 0);
});

afterEach(() => {
    stops.forEach(stop => stop());
    stops = [];
    // No send left pending for the next test.
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
});

const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};
const sent = () => core.callsOf("setAudioEffects").map(args => args.settings as typeof DEFAULT_AUDIO_EFFECTS);
const saved = () => JSON.parse((globalThis as { __kv?: Map<string, string> }).__kv!.get("music-settings") ?? "{}").audioEffects;

describe("setAudioEffects", () => {
    it("changes the sound at once and saves the settings", async () => {
        setAudioEffects({ bassDb: 4 });
        expect(settings().audioEffects.bassDb).toBe(4);
        await flush();
        expect(sent()).toEqual([{ ...DEFAULT_AUDIO_EFFECTS, bassDb: 4 }]);
        expect(saved().bassDb).toBe(4);
    });

    it("sends a dragged slider at most every 30 ms, the latest value, saving only then", async () => {
        setAudioEffects({ balance: 0.1 });
        setAudioEffects({ balance: 0.2 });
        setAudioEffects({ balance: 0.3 });
        // The screen shows every step; the player and the saved settings get the latest.
        expect(settings().audioEffects.balance).toBe(0.3);
        await flush();
        expect(sent().map(s => s.balance)).toEqual([0.1]);
        expect(saved().balance).toBe(0.1);
        jest.advanceTimersByTime(30);
        await flush();
        expect(sent().map(s => s.balance)).toEqual([0.1, 0.3]);
        expect(saved().balance).toBe(0.3);
    });

    it("warns when the player won't take them", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        core.handle("setAudioEffects", () => {
            throw new Error("no output");
        });
        setAudioEffects({ width: 1.5 });
        await flush();
        expect(warn).toHaveBeenCalledWith("Couldn't apply the equalizer settings:", expect.anything());
        warn.mockRestore();
    });
});

describe("readyToPlay", () => {
    it("plays a song file at once while not normalizing", async () => {
        expect(await readyToPlay(track("a"), "file:///kept/a.m4a")).toBe("file:///kept/a.m4a");
        expect(core.callsOf("measureLoudness")).toEqual([]);
    });

    it("waits for a song file to be measured, at most 5 seconds", async () => {
        normalize(true);
        expect(await readyToPlay(track("a"), "file:///kept/a.m4a")).toBe("file:///kept/a.m4a");
        expect(core.callsOf("measureLoudness")).toEqual([{ uri: "file:///kept/a.m4a", waitMs: 5000 }]);
    });

    it("plays anyway when measuring fails", async () => {
        normalize(true);
        core.handle("measureLoudness", () => {
            throw new Error("bad file");
        });
        expect(await readyToPlay(track("a"), "file:///kept/a.m4a")).toBe("file:///kept/a.m4a");
    });

    it("streams a song that isn't downloading as it is", async () => {
        normalize(true);
        expect(await readyToPlay(track("a"), "http://server/a")).toBe("http://server/a");
        expect(core.callsOf("measureLoudness")).toEqual([]);
    });

    it("streams a downloading song while not normalizing, measuring its file once it's all here", async () => {
        let finish!: (path: string) => void;
        mockDownloads.set("a", new Promise(resolve => (finish = resolve)));
        expect(await readyToPlay(track("a"), "http://127.0.0.1:9/s")).toBe("http://127.0.0.1:9/s");
        finish("file:///cache/a.m4a");
        await flush();
        expect(core.callsOf("songFile")).toEqual([{ uri: "http://127.0.0.1:9/s", file: "file:///cache/a.m4a" }]);
    });

    it("waits for a quick download while normalizing, then plays its file measured", async () => {
        normalize(true);
        let finish!: (path: string) => void;
        mockDownloads.set("a", new Promise(resolve => (finish = resolve)));
        const ready = readyToPlay(track("a"), "http://127.0.0.1:9/s");
        jest.advanceTimersByTime(1200);
        finish("file:///cache/a.m4a");
        expect(await ready).toBe("file:///cache/a.m4a");
        // The rest of the 5 seconds for measuring.
        expect(core.callsOf("measureLoudness")).toEqual([{ uri: "file:///cache/a.m4a", waitMs: 3800 }]);
    });

    it("streams after 5 seconds when the download is slow, or when it fails", async () => {
        normalize(true);
        mockDownloads.set("a", new Promise(() => {}));
        const ready = readyToPlay(track("a"), "http://127.0.0.1:9/s");
        await flush();
        jest.advanceTimersByTime(5000);
        expect(await ready).toBe("http://127.0.0.1:9/s");

        const failed = Promise.reject(new Error("lost"));
        mockDownloads.set("b", failed);
        expect(await readyToPlay(track("b"), "http://127.0.0.1:9/b")).toBe("http://127.0.0.1:9/b");
        expect(core.callsOf("measureLoudness")).toEqual([]);
        expect(core.callsOf("songFile")).toEqual([]);
    });
});

describe("measureSoon", () => {
    it("measures the next songs' files, only while normalizing", async () => {
        measureSoon([track("a")]);
        normalize(true);
        measureSoon([]);
        await flush();
        expect(core.callsOf("analyzeSoon")).toEqual([]);
        measureSoon([track("a"), track("b")]);
        await flush();
        expect(core.callsOf("analyzeSoon")).toEqual([
            { uris: ["file:///kept/a.m4a", "file:///cache/a.m4a", "file:///kept/b.m4a", "file:///cache/b.m4a"] },
        ]);
    });

    it("ignores a failure", async () => {
        normalize(true);
        core.handle("analyzeSoon", () => {
            throw new Error("busy");
        });
        measureSoon([track("a")]);
        await flush();
    });
});

describe("startEqualizer", () => {
    it("gives the player the saved settings", async () => {
        useSettings.setState({ audioEffects: { ...DEFAULT_AUDIO_EFFECTS, trebleDb: -2 } });
        stops.push(startEqualizer());
        await flush();
        expect(sent()).toEqual([{ ...DEFAULT_AUDIO_EFFECTS, trebleDb: -2 }]);
    });

    it("warns when the player won't take them", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        core.handle("setAudioEffects", () => {
            throw new Error("no output");
        });
        stops.push(startEqualizer());
        await flush();
        expect(warn).toHaveBeenCalledWith("Couldn't apply the equalizer settings:", expect.anything());
        warn.mockRestore();
    });

    it("measures the library 3 s after it settles, and again when it changes", async () => {
        normalize(true);
        library.setState({ tracks: [track("a")] });
        stops.push(startEqualizer());
        jest.advanceTimersByTime(2999);
        await flush();
        expect(core.callsOf("analyzeLibrary")).toEqual([]);
        jest.advanceTimersByTime(1);
        await flush();
        expect(core.callsOf("analyzeLibrary")).toEqual([{ uris: ["file:///kept/a.m4a", "file:///cache/a.m4a"] }]);
        // A scan adding songs in batches: measured once it settles.
        library.setState({ tracks: [track("a"), track("b")] });
        jest.advanceTimersByTime(2000);
        library.setState({ tracks: [track("a"), track("b"), track("c")] });
        jest.advanceTimersByTime(3000);
        await flush();
        expect(core.callsOf("analyzeLibrary")).toHaveLength(2);
        expect(core.callsOf("analyzeLibrary")[1].uris).toHaveLength(6);
    });

    it("measures nothing while not normalizing or with an empty library, starting when turned on", async () => {
        library.setState({ tracks: [track("a")] });
        stops.push(startEqualizer());
        jest.advanceTimersByTime(5000);
        await flush();
        expect(core.callsOf("analyzeLibrary")).toEqual([]);
        // Another setting changing doesn't start it.
        useSettings.setState({ audioEffects: { ...settings().audioEffects, bassDb: 1 } });
        normalize(true);
        jest.advanceTimersByTime(3000);
        await flush();
        expect(core.callsOf("analyzeLibrary")).toHaveLength(1);
        library.setState({ tracks: [] });
        jest.advanceTimersByTime(3000);
        await flush();
        expect(core.callsOf("analyzeLibrary")).toHaveLength(1);
    });

    it("warns when measuring the library can't start, and stops for good", async () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        normalize(true);
        library.setState({ tracks: [track("a")] });
        core.handle("analyzeLibrary", () => {
            throw new Error("busy");
        });
        const stop = startEqualizer();
        jest.advanceTimersByTime(3000);
        await flush();
        expect(warn).toHaveBeenCalledWith("Couldn't start measuring the library:", expect.anything());
        library.setState({ tracks: [track("b")] });
        stop();
        jest.advanceTimersByTime(10_000);
        normalize(false);
        normalize(true);
        jest.advanceTimersByTime(10_000);
        await flush();
        expect(core.callsOf("analyzeLibrary")).toHaveLength(1);
        warn.mockRestore();
    });
});

describe("useLoudnessBacklog", () => {
    it("polls how many songs are left every 2 s while normalizing", async () => {
        let left = 40;
        core.handle("loudnessBacklog", () => left);
        const { result, rerender } = await renderHook(({ on }: { on: boolean }) => useLoudnessBacklog(on), { initialProps: { on: true } });
        await act(flush);
        expect(result.current).toBe(40);
        left = 12;
        await act(async () => {
            jest.advanceTimersByTime(2000);
            await flush();
        });
        expect(result.current).toBe(12);
        await rerender({ on: false });
        expect(result.current).toBe(0);
        const polls = core.callsOf("loudnessBacklog").length;
        await act(async () => {
            jest.advanceTimersByTime(10_000);
            await flush();
        });
        expect(core.callsOf("loudnessBacklog")).toHaveLength(polls);
    });

    it("shows nothing while off, and keeps the last count when a poll fails", async () => {
        const { result, rerender } = await renderHook(({ on }: { on: boolean }) => useLoudnessBacklog(on), { initialProps: { on: false } });
        expect(result.current).toBe(0);
        expect(core.callsOf("loudnessBacklog")).toEqual([]);
        core.handle("loudnessBacklog", () => 5);
        await rerender({ on: true });
        await act(flush);
        expect(result.current).toBe(5);
        core.handle("loudnessBacklog", () => {
            throw new Error("busy");
        });
        await act(async () => {
            jest.advanceTimersByTime(2000);
            await flush();
        });
        expect(result.current).toBe(5);
    });
});
