import { act, renderHook } from "@testing-library/react-native";
import { SMALL_COVER_SIZE } from "@music/api-client";
import { fs } from "../../test/fake-file-system";
import { core } from "../../test/fake-native";
import { useFolder } from "../library/folder";
import * as covers from "./covers";

const mockClient = {
    artworkUrl: jest.fn((id: string, size?: number) => `https://srv/art/${id}${size ? `?size=${size}` : ""}`),
    authHeaders: jest.fn(() => ({ Authorization: "Bearer t" })),
};
jest.mock("../server/session", () => ({ serverClient: jest.fn(async () => mockClient) }));

const DIR = "file:///cache/covers-v2/";
const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

// The module remembers songs without covers and failures, so each test
// uses songs of its own.
beforeEach(() => useFolder.setState({ paths: new Map() }));
afterEach(() => jest.useRealTimers());

describe("covers", () => {
    it("drops the old covers folder when loaded", () => {
        fs.put("file:///cache/covers/a.img");
        jest.isolateModules(() => require("./covers"));
        expect(fs.files.size).toBe(0);
    });

    it("picks a small cover for small views", () => {
        expect(covers.coverVariant(120)).toBe("small");
        expect(covers.coverVariant(121)).toBe("full");
    });

    it("downloads a cover from the server once, sharing a download in progress", async () => {
        let answered = 0;
        fs.download = async url => (answered++, expect(url).toBe("https://srv/art/t1/x"), "img");
        const [x, y] = [covers.ensureCover("t1/x"), covers.ensureCover("t1/x")];
        await expect(x).resolves.toBe(`${DIR}t1_x.img`);
        await expect(y).resolves.toBe(`${DIR}t1_x.img`);
        expect(answered).toBe(1);
        await expect(covers.ensureCover("t1/x")).resolves.toBe(`${DIR}t1_x.img`);
        expect(covers.cachedCover("t1/x")).toBe(`${DIR}t1_x.img`);
        // A full cover does for a small one.
        expect(covers.cachedCover("t1/x", "small")).toBe(`${DIR}t1_x.img`);
    });

    it("downloads small covers as thumbnails", async () => {
        fs.download = async url => (expect(url).toBe(`https://srv/art/t4?size=${SMALL_COVER_SIZE}`), "s");
        await expect(covers.ensureCover("t4", "small")).resolves.toBe(`${DIR}t4.s.img`);
        expect(covers.cachedCover("t4", "small")).toBe(`${DIR}t4.s.img`);
        expect(covers.cachedCover("t4")).toBeNull();
    });

    it("remembers songs without a cover", async () => {
        fs.download = async () => "";
        await expect(covers.ensureCover("t5")).resolves.toBeNull();
        fs.download = jest.fn(async () => "img");
        await expect(covers.ensureCover("t5")).resolves.toBeNull();
        expect(fs.download).not.toHaveBeenCalled();
        expect(fs.files.size).toBe(0);
    });

    it("treats a 404 as no cover", async () => {
        fs.download = async () => {
            throw new Error("status: 404");
        };
        await expect(covers.ensureCover("t6")).resolves.toBeNull();
        fs.download = jest.fn(async () => "img");
        await expect(covers.ensureCover("t6")).resolves.toBeNull();
        expect(fs.download).not.toHaveBeenCalled();
    });

    it("asks shown songs to try again a few times when offline", async () => {
        jest.useFakeTimers();
        fs.download = async () => {
            throw new Error("offline");
        };
        const { result } = await renderHook(() => covers.useCover("t7"));
        await act(flush);
        expect(result.current).toBeNull();
        fs.put(`${DIR}t7.img.part`);
        for (let attempt = 1; attempt <= 3; attempt++) {
            await act(async () => {
                jest.advanceTimersByTime(15_000 * attempt);
                await flush();
            });
        }
        // Three retries, then it stops asking.
        fs.download = async () => "img";
        await act(async () => {
            jest.advanceTimersByTime(60_000);
            await flush();
        });
        expect(result.current).toBeNull();
        expect(fs.files.has(`${DIR}t7.img.part`)).toBe(false);
        // A fresh ask (e.g. the row shown again) finds it.
        await expect(covers.ensureCover("t7")).resolves.toBe(`${DIR}t7.img`);
    });

    it("reads a cover from a song in the music folder", async () => {
        useFolder.setState({ paths: new Map([["t8", "/m/a.m4a"]]) });
        fs.put("file:///tmp/extracted.jpg", "jpg");
        fs.put(`${DIR}t8.img`, "");
        core.handle("artwork", args => (expect(args).toEqual({ path: "/m/a.m4a" }), "/tmp/extracted.jpg"));
        await expect(covers.ensureCover("t8", "small")).resolves.toBe(`${DIR}t8.img`);
        expect(fs.files.get(`${DIR}t8.img`)?.content).toBe("jpg");
    });

    it("creates the folder for a cover from the music folder", async () => {
        fs.dirs.delete(DIR);
        useFolder.setState({ paths: new Map([["t9", "/m/a.m4a"]]) });
        fs.put("file:///tmp/x.jpg", "jpg");
        fs.dirs.delete(DIR);
        core.handle("artwork", () => "/tmp/x.jpg");
        await expect(covers.ensureCover("t9")).resolves.toBe(`${DIR}t9.img`);
    });

    it("remembers a song in the music folder without a cover", async () => {
        useFolder.setState({ paths: new Map([["t10", "/m/a.m4a"]]) });
        core.handle("artwork", () => null);
        await expect(covers.ensureCover("t10")).resolves.toBeNull();
        await expect(covers.ensureCover("t10")).resolves.toBeNull();
        expect(core.callsOf("artwork")).toHaveLength(1);
    });

    it("replaces a stale cover and leftover part", async () => {
        fs.put(`${DIR}t11.img`, "");
        fs.put(`${DIR}t11.img.part`, "half");
        fs.download = async () => "new";
        await covers.ensureCover("t11");
        expect(fs.files.get(`${DIR}t11.img`)?.content).toBe("new");
    });

    it("forgets a changed cover, telling shown songs", async () => {
        fs.put(`${DIR}t12.img`, "old");
        fs.put(`${DIR}t12.s.img`, "old");
        const { result } = await renderHook(() => covers.useCover("t12"));
        expect(result.current).toBe(`${DIR}t12.img`);
        fs.download = async () => "new";
        await act(async () => {
            covers.forgetCover("t12");
            await flush();
        });
        expect(fs.files.get(`${DIR}t12.img`)?.content).toBe("new");
        expect(fs.files.has(`${DIR}t12.s.img`)).toBe(false);
        covers.forgetCover("zzz");
    });

    it("shows a small cover while the full one loads, and nothing without a song", async () => {
        fs.put(`${DIR}t13.s.img`, "small");
        let release!: () => void;
        fs.download = () => new Promise(resolve => (release = () => resolve("full")));
        const { result, rerender } = await renderHook(({ id }: { id: string | null }) => covers.useCover(id), { initialProps: { id: "t13" as string | null } });
        expect(result.current).toBe(`${DIR}t13.s.img`);
        await act(async () => {
            release();
            await flush();
        });
        expect(result.current).toBe(`${DIR}t13.img`);
        await rerender({ id: null });
        expect(result.current).toBeNull();
    });

    it("ignores a cover that arrives after the view moved on", async () => {
        let release!: () => void;
        fs.download = () => new Promise(resolve => (release = () => resolve("t14")));
        const { result, rerender } = await renderHook(({ id }: { id: string }) => covers.useCover(id), { initialProps: { id: "t14" } });
        fs.download = async () => "";
        await rerender({ id: "b" });
        await act(async () => {
            release();
            await flush();
        });
        expect(result.current).toBeNull();
    });
});
