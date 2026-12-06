import { beforeEach, describe, expect, it, vi } from "vitest";

type SettingsModule = typeof import("./settings");
let s: SettingsModule;

/** A fresh copy of the module, so its in-memory cache starts empty. */
async function load(): Promise<SettingsModule> {
    vi.resetModules();
    return import("./settings");
}

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };

beforeEach(async () => {
    localStorage.clear();
    s = await load();
});

describe("loadSettings", () => {
    it("returns defaults without saved settings", () => {
        const settings = s.loadSettings();
        expect(settings).toMatchObject({ musicFolder: null, volume: 0.05, looping: true, server: null, songQuality: "original" });
        expect(s.hasServer()).toBe(false);
    });

    it("returns copies the caller can't use to change the cache", () => {
        s.mergeSettings({ server, downloadedPlaylists: ["p"] });
        const copy = s.loadSettings();
        copy.downloadedPlaylists.push("x");
        copy.server!.host = "evil";
        copy.idleCard.hideCard = true;
        const again = s.loadSettings();
        expect(again.downloadedPlaylists).toEqual(["p"]);
        expect(again.server!.host).toBe("h");
        expect(again.idleCard.hideCard).toBe(false);
        expect(s.hasServer()).toBe(true);
    });

    it("fills in fields missing from older saved settings", async () => {
        localStorage.setItem("music-player-settings", JSON.stringify({ musicFolder: "/m", idleCard: { hideCard: true } }));
        s = await load();
        const settings = s.loadSettings();
        expect(settings.musicFolder).toBe("/m");
        expect(settings.idleCard).toEqual({ ...s.DEFAULT_IDLE_CARD, hideCard: true });
        expect(settings.visualizer).toEqual(s.DEFAULT_VISUALIZER);
    });

    it("drops a server paired the old way but keeps the rest", async () => {
        localStorage.setItem("music-player-settings", JSON.stringify({ musicFolder: "/m", server: { url: "http://x", token: "t" } }));
        s = await load();
        expect(s.loadSettings()).toMatchObject({ musicFolder: "/m", server: null });
    });

    it.each([
        ["corrupt JSON", "{oops"],
        ["a bad volume", JSON.stringify({ volume: "loud" })],
        ["a bad idle card position", JSON.stringify({ idleCard: { position: "nowhere" } })],
        ["a bad bounce speed", JSON.stringify({ idleCard: { bounceSpeed: "warp" } })],
        ["a bad idle card flag", JSON.stringify({ idleCard: { hideCover: 1 } })],
        ["a bad visualizer", JSON.stringify({ visualizer: { sensitivity: 9 } })],
        ["a bad idle visualizer", JSON.stringify({ idleVisualizer: { size: "huge" } })],
        ["an out-of-range idle time", JSON.stringify({ idleHideSeconds: 0 })],
        ["a bad cache limit", JSON.stringify({ cacheLimitMb: -1 })],
        ["a bad song quality", JSON.stringify({ songQuality: "lossless" })],
        ["non-string kept songs", JSON.stringify({ keptSongs: [1] })],
        ["a fractional queue index", JSON.stringify({ mainQueueIndex: 1.5 })],
        ["a non-object", JSON.stringify(5)],
        ["null idle card", JSON.stringify({ idleCard: null, visualizer: null, idleVisualizer: null })],
    ])("falls back to defaults for %s", async (_, raw) => {
        localStorage.setItem("music-player-settings", raw);
        s = await load();
        const settings = s.loadSettings();
        if (raw.includes('"idleCard":null')) {
            // Null sub-objects are filled from defaults, so they still validate.
            expect(settings.idleCard).toEqual(s.DEFAULT_IDLE_CARD);
        } else {
            expect(settings.volume).toBe(0.05);
            expect(settings.idleHideSeconds).toBe(10);
        }
    });

    it("accepts a full valid document", async () => {
        const valid = { ...s.loadSettings(), musicFolder: "/m", mainQueueIndex: 3, cacheLimitMb: 512, server, songQuality: "small" };
        localStorage.setItem("music-player-settings", JSON.stringify(valid));
        s = await load();
        expect(s.loadSettings()).toEqual(valid);
    });
});

describe("saving", () => {
    it("saves to storage and merges partial changes", async () => {
        s.mergeSettings({ volume: 0.5 });
        s.mergeSettings({ looping: false });
        expect(JSON.parse(localStorage.getItem("music-player-settings")!)).toMatchObject({ volume: 0.5, looping: false });
        const fresh = await load();
        expect(fresh.loadSettings()).toMatchObject({ volume: 0.5, looping: false });
    });

    it("keeps the change in memory when storage fails", () => {
        const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("quota");
        });
        s.saveSettings({ ...s.loadSettings(), volume: 0.9 });
        expect(s.loadSettings().volume).toBe(0.9);
        spy.mockRestore();
    });
});

describe("queue snapshot", () => {
    it("is null when none was saved", () => {
        expect(s.loadQueueSnapshot()).toBeNull();
    });

    it("round-trips a snapshot", () => {
        const snapshot = { source: { kind: "playlist", id: "p", name: "Mix" } as const, trackIds: ["a", "b"], shuffleOrder: [1, 0] };
        s.saveQueueSnapshot(snapshot);
        expect(s.loadQueueSnapshot()).toEqual(snapshot);
        s.saveQueueSnapshot({ source: null, trackIds: [] });
        expect(s.loadQueueSnapshot()).toEqual({ source: null, trackIds: [] });
    });

    it.each([
        ["corrupt", "{"],
        ["an unknown source kind", JSON.stringify({ source: { kind: "radio", name: "x" }, trackIds: [] })],
        ["a source without a name", JSON.stringify({ source: { kind: "library" }, trackIds: [] })],
        ["a non-string source id", JSON.stringify({ source: { kind: "playlist", name: "x", id: 3 }, trackIds: [] })],
        ["non-string ids", JSON.stringify({ source: null, trackIds: [1] })],
        ["a bad shuffle order", JSON.stringify({ source: null, trackIds: [], shuffleOrder: [0.5] })],
        ["a non-array shuffle order", JSON.stringify({ source: null, trackIds: [], shuffleOrder: "x" })],
        ["not an object", "3"],
        ["a non-object source", JSON.stringify({ source: "x", trackIds: [] })],
    ])("ignores a snapshot that is %s", (_, raw) => {
        localStorage.setItem("music-player-queue", raw);
        expect(s.loadQueueSnapshot()).toBeNull();
    });

    it("ignores storage failures when saving", () => {
        const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("quota");
        });
        expect(() => s.saveQueueSnapshot({ source: null, trackIds: [] })).not.toThrow();
        spy.mockRestore();
    });
});
