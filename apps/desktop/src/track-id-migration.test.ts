import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadQueueSnapshot, saveQueueSnapshot } from "./settings";
import { track } from "./test/fixtures";
import { onInvoke } from "./test/tauri";
import { migrateLegacyTrackIds } from "./track-id-migration";

const replaceTrackIds = vi.fn(async (_changes: Map<string, string>) => {});
vi.mock("./stores/collections-store", () => ({ replaceTrackIds: (changes: Map<string, string>) => replaceTrackIds(changes) }));
const remapImportTrackIds = vi.fn();
vi.mock("./spotify/import-store", () => ({ remapImportTrackIds: (changes: unknown) => remapImportTrackIds(changes) }));

const songs = [track({ id: "new-a", uri: "/m/a.mp3" }), track({ id: "same", uri: "/m/b.mp3" }), track({ id: "c", uri: "/m/c.mp3" })];

beforeEach(() => {
    localStorage.clear();
    replaceTrackIds.mockClear();
    remapImportTrackIds.mockClear();
    onInvoke("legacy_track_ids", { "/m/a.mp3": "old-a", "/m/b.mp3": "same" });
});

describe("migrateLegacyTrackIds", () => {
    it("moves saved references to content ids once", async () => {
        saveQueueSnapshot({ source: null, trackIds: ["old-a", "x"] });
        await migrateLegacyTrackIds(songs);
        const changes = new Map([["old-a", "new-a"]]);
        expect(replaceTrackIds).toHaveBeenCalledWith(changes);
        expect(remapImportTrackIds).toHaveBeenCalledWith(changes);
        expect(loadQueueSnapshot()?.trackIds).toEqual(["new-a", "x"]);
        expect(localStorage.getItem("music-track-ids-migrated")).toBe("1");
        await migrateLegacyTrackIds(songs);
        expect(replaceTrackIds).toHaveBeenCalledTimes(1);
    });

    it("skips an empty library and needs no changes when ids match", async () => {
        await migrateLegacyTrackIds([]);
        expect(localStorage.getItem("music-track-ids-migrated")).toBeNull();
        onInvoke("legacy_track_ids", {});
        await migrateLegacyTrackIds(songs);
        expect(replaceTrackIds).not.toHaveBeenCalled();
        expect(localStorage.getItem("music-track-ids-migrated")).toBe("1");
    });

    it("works without a saved queue", async () => {
        await migrateLegacyTrackIds(songs);
        expect(loadQueueSnapshot()).toBeNull();
    });

    it("logs a failure and tries again next time", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        replaceTrackIds.mockRejectedValueOnce(new Error("disk"));
        await migrateLegacyTrackIds(songs);
        expect(error).toHaveBeenCalled();
        expect(localStorage.getItem("music-track-ids-migrated")).toBeNull();
        await migrateLegacyTrackIds(songs);
        expect(localStorage.getItem("music-track-ids-migrated")).toBe("1");
        error.mockRestore();
    });

    it("shares a running migration", () => {
        const first = migrateLegacyTrackIds(songs);
        expect(migrateLegacyTrackIds(songs)).toBe(first);
        return first;
    });
});
