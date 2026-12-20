const mockPick = jest.fn(async (_options: unknown): Promise<unknown> => ({ canceled: true, assets: [] }));
jest.mock("expo-document-picker", () => ({ getDocumentAsync: (options: unknown) => mockPick(options) }));
const mockClient = {
    libraryUploadUrl: (path: string) => `http://srv/upload/${path}`,
    authHeaders: () => ({ Authorization: "Bearer t" }),
};
const mockConnect = jest.fn(async () => {});
jest.mock("../server/session", () => ({
    connectServer: () => mockConnect(),
    serverClient: jest.fn(async () => mockClient),
    describeServerError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
const mockRefresh = jest.fn(async () => {});
/** The folder the user confirms (folder.test.ts tests the asking). */
const mockConfirm = jest.fn(async (): Promise<string> => "/storage/Music");
jest.mock("../library/folder", () => ({
    ...jest.requireActual("../library/folder"),
    confirmMusicFolder: () => mockConfirm(),
}));
jest.mock("../library/library-store", () => ({ refreshLibrary: () => mockRefresh() }));
const mockNotify = jest.fn();
jest.mock("../ui/toast-store", () => ({ notify: (message: string) => mockNotify(message) }));

import { fs } from "../../test/fake-file-system";
import { core } from "../../test/fake-native";
import { serverClient } from "../server/session";
import { updateSettings } from "../settings";
import { uploadFromPhone, useUploads } from "./upload";

const SERVER = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };
const asset = (name: string, mimeType: string | undefined = "audio/mpeg") => ({ name, mimeType: mimeType as string | undefined, uri: `file:///cache/picked/${name || "x"}` });
let upload: jest.Mock;

function picks(...files: ReturnType<typeof asset>[]) {
    for (const file of files) fs.put(file.uri, `audio ${file.name}`);
    mockPick.mockResolvedValueOnce({ canceled: false, assets: files });
}

beforeEach(() => {
    jest.clearAllMocks();
    mockConfirm.mockReset().mockResolvedValue("/storage/Music");
    updateSettings({ server: SERVER, musicFolder: "/storage/Music" });
    useUploads.setState({ progress: null, last: null });
    upload = jest.fn(async () => ({ status: 201, body: "" }));
    fs.upload = upload;
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(Date, "now").mockReturnValue(42);
});
afterEach(() => jest.restoreAllMocks());

describe("picking", () => {
    it("asks for audio files, copied into the cache", async () => {
        await uploadFromPhone();
        expect(mockPick).toHaveBeenCalledWith({ type: "audio/*", multiple: true, copyToCacheDirectory: true });
        expect(mockNotify).not.toHaveBeenCalled();
    });

    it("does nothing with nothing picked", async () => {
        mockPick.mockResolvedValueOnce({ canceled: false, assets: [] });
        await uploadFromPhone();
        expect(mockConnect).not.toHaveBeenCalled();
        expect(useUploads.getState().last).toBeNull();
    });

    it("says when the picker won't open", async () => {
        mockPick.mockRejectedValueOnce(new Error("no activity"));
        await uploadFromPhone();
        expect(mockNotify).toHaveBeenCalledWith("Couldn't open your files: Error: no activity");
    });

    it("doesn't start while a batch is being sent", async () => {
        useUploads.setState({ progress: { done: 0, total: 1, current: "x" } });
        await uploadFromPhone();
        expect(mockPick).not.toHaveBeenCalled();
    });
});

describe("to the server", () => {
    it("sends each song under Uploads/, after reconnecting", async () => {
        picks(asset("a.mp3"), asset("b.FLAC", "audio/flac"));
        const progress: unknown[] = [];
        const unsubscribe = useUploads.subscribe(s => progress.push(s.progress));
        await uploadFromPhone();
        unsubscribe();

        expect(mockConnect).toHaveBeenCalled();
        expect(upload.mock.calls).toEqual([
            [
                "file:///cache/picked/a.mp3",
                "http://srv/upload/Uploads/a.mp3",
                { httpMethod: "PUT", headers: { Authorization: "Bearer t", "Content-Type": "application/octet-stream" } },
            ],
            ["file:///cache/picked/b.FLAC", "http://srv/upload/Uploads/b.FLAC", expect.anything()],
        ]);
        expect(progress).toEqual([
            { done: 0, total: 2, current: "" },
            { done: 0, total: 2, current: "a.mp3" },
            { done: 1, total: 2, current: "b.FLAC" },
            null,
            null,
        ]);
        expect(useUploads.getState().last).toBe("2 added");
        expect(mockNotify).toHaveBeenCalledWith("2 added");
        expect(mockRefresh).toHaveBeenCalled();
        // The cached copies are removed.
        expect(fs.files.has("file:///cache/picked/a.mp3")).toBe(false);
    });

    it("names files the server accepts", async () => {
        picks(
            asset("folder/.hidden.m4a"),
            asset("voice note", "audio/MP4"),
            asset("", "audio/ogg"),
            asset("readme.txt", "text/plain"),
            { ...asset("noext"), mimeType: undefined },
        );
        await uploadFromPhone();
        expect(upload.mock.calls.map(c => c[1])).toEqual([
            "http://srv/upload/Uploads/hidden.m4a",
            "http://srv/upload/Uploads/voice note.m4a",
            "http://srv/upload/Uploads/Song 42.ogg",
        ]);
        expect(useUploads.getState().last).toBe(
            "3 added · 2 failed\nreadme.txt: not a format the server can play\nnoext: not a format the server can play",
        );
        expect(console.warn).toHaveBeenCalledWith("Uploads failed:", expect.any(Array));
    });

    it("counts songs the server already had, and lists what it refused", async () => {
        picks(asset("a.mp3"), asset("b.mp3"), asset("c.mp3"), asset("d.mp3"), asset("e.mp3"));
        upload
            .mockResolvedValueOnce({ status: 200, body: "" })
            .mockResolvedValueOnce({ status: 400, body: JSON.stringify({ error: { message: "Not audio" } }) })
            .mockResolvedValueOnce({ status: 500, body: "oops" })
            .mockResolvedValueOnce({ status: 413, body: "{}" })
            .mockRejectedValueOnce(new Error("reset"));
        await uploadFromPhone();
        expect(useUploads.getState().last).toBe(
            "1 already in your library · 4 failed\nb.mp3: Not audio\nc.mp3: The server refused the file.\nd.mp3: The server refused the file.",
        );
        expect(mockRefresh).not.toHaveBeenCalled();
    });

    it("reports a lost connection", async () => {
        picks(asset("a.mp3"));
        (serverClient as jest.Mock).mockRejectedValueOnce(new Error("Not connected to the server."));
        await uploadFromPhone();
        expect(useUploads.getState()).toEqual({ progress: null, last: "1 failed\nNot connected to the server." });
    });

    it("carries on when a cached copy is already gone", async () => {
        mockPick.mockResolvedValueOnce({ canceled: false, assets: [asset("a.mp3")] });
        const { File } = require("expo-file-system");
        jest.spyOn(File.prototype, "delete").mockImplementation(() => {
            throw new Error("missing");
        });
        await uploadFromPhone();
        expect(useUploads.getState().last).toBe("1 added");
    });
});

describe("into the music folder", () => {
    beforeEach(() => updateSettings({ server: null }));

    it("copies each song under Uploads/ and tells Android", async () => {
        picks(asset("a.mp3"), asset("b.mp3"));
        fs.put("file:///storage/Music/Uploads/b.mp3", "already");
        await uploadFromPhone();
        expect(fs.files.get("file:///storage/Music/Uploads/a.mp3")?.content).toBe("audio a.mp3");
        expect(fs.files.get("file:///storage/Music/Uploads/b.mp3")?.content).toBe("already");
        expect(core.native.scanFiles).toHaveBeenCalledWith(["/storage/Music/Uploads/a.mp3"]);
        expect(useUploads.getState().last).toBe("1 added");
        expect(mockConnect).not.toHaveBeenCalled();
    });

    it("copies into the folder the user confirms, and lists what it couldn't copy", async () => {
        mockConfirm.mockResolvedValue("/storage/emulated/0/Music");
        // The second file isn't a format it can play; the third isn't there to copy.
        picks(asset("a.mp3"));
        mockPick.mockReset().mockResolvedValueOnce({ canceled: false, assets: [asset("a.mp3"), asset("odd.bin", "x"), asset("gone.mp3")] });
        core.native.scanFiles.mockRejectedValueOnce(new Error("no"));
        await uploadFromPhone();
        expect(fs.files.has("file:///storage/emulated/0/Music/Uploads/a.mp3")).toBe(true);
        expect(useUploads.getState().last).toMatch(/^1 added · 2 failed\nodd\.bin: not a format the app can play\ngone\.mp3: /);
    });

    it("words errors that aren't Errors", async () => {
        picks(asset("a.mp3"));
        const { File } = require("expo-file-system");
        jest.spyOn(File.prototype, "copy").mockImplementationOnce(() => {
            throw "disk full";
        });
        await uploadFromPhone();
        expect(useUploads.getState().last).toBe("1 failed\na.mp3: disk full");
    });

    it("adds nothing without a folder to save in, saying why", async () => {
        picks(asset("a.mp3"));
        mockConfirm.mockRejectedValueOnce(new Error("No folder was chosen for your songs, so nothing was saved."));
        await uploadFromPhone();
        expect(useUploads.getState().last).toBe("1 failed\nNo folder was chosen for your songs, so nothing was saved.");
        mockConfirm.mockRejectedValueOnce("plain");
        picks(asset("b.mp3"));
        await uploadFromPhone();
        expect(useUploads.getState().last).toBe("1 failed\nplain");
    });
});
