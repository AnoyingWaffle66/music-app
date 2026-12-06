import { describe, expect, it, vi } from "vitest";
import { legacyTrackIds, scanMusicFolder } from "./music-library";
import { disableNativeContextMenu, EDITABLE_SELECTOR } from "./native-behavior";
import { desktopPeerLibrary } from "./peer/peer-library";
import { ALL_SONGS_SOURCE, HISTORY_SOURCE, LIKED_SONGS_SOURCE, playlistSource, SEARCH_SOURCE } from "./playback-sources";
import { PlaybackState } from "./enums/PlaybackState";
import { invokeCalls, onInvoke } from "./test/tauri";
import { playlist } from "./test/fixtures";

describe("music-library", () => {
    it("scans a folder and maps legacy ids through Tauri", async () => {
        onInvoke("scan_music_folder", [{ id: "a" }]);
        onInvoke("legacy_track_ids", { "/a.mp3": "old" });
        expect(await scanMusicFolder("/m")).toEqual([{ id: "a" }]);
        expect(await legacyTrackIds(["/a.mp3"])).toEqual({ "/a.mp3": "old" });
        expect(invokeCalls("scan_music_folder")).toEqual([{ path: "/m" }]);
        expect(invokeCalls("legacy_track_ids")).toEqual([{ uris: ["/a.mp3"] }]);
    });
});

describe("peer library", () => {
    it("runs commands and reads the document through Tauri", async () => {
        onInvoke("peer_run", "ran");
        onInvoke("peer_document", { playlists: [] });
        await expect(desktopPeerLibrary.run({ type: "deletePlaylist", playlistId: "p" })).resolves.toBe("ran");
        await expect(desktopPeerLibrary.document()).resolves.toEqual({ playlists: [] });
        expect(invokeCalls("peer_run")).toEqual([{ command: { type: "deletePlaylist", playlistId: "p" } }]);
    });
});

describe("playback sources", () => {
    it("names each source", () => {
        expect(ALL_SONGS_SOURCE).toEqual({ kind: "library", name: "All Songs" });
        expect(SEARCH_SOURCE.kind).toBe("search");
        expect(LIKED_SONGS_SOURCE.kind).toBe("liked");
        expect(HISTORY_SOURCE.kind).toBe("history");
        expect(playlistSource(playlist("p", [], { name: "Mix" }))).toEqual({ kind: "playlist", id: "p", name: "Mix" });
        expect(PlaybackState.STOPPED).toBe(2);
    });
});

describe("disableNativeContextMenu", () => {
    it("blocks the WebView menu except in text fields", () => {
        disableNativeContextMenu();
        document.body.innerHTML = `<div id="plain"></div><input id="field" /><div contenteditable="true"><span id="rich"></span></div><div contenteditable="false" id="off"></div>`;
        const fire = (id: string) => {
            const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
            document.getElementById(id)!.dispatchEvent(event);
            return event.defaultPrevented;
        };
        expect(fire("plain")).toBe(true);
        expect(fire("field")).toBe(false);
        expect(fire("rich")).toBe(false);
        expect(fire("off")).toBe(true);
        expect(EDITABLE_SELECTOR).toContain("input");

        const event = new MouseEvent("contextmenu", { cancelable: true });
        Object.defineProperty(event, "target", { value: null });
        document.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        vi.restoreAllMocks();
    });
});
