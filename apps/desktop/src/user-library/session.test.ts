import { LocalJsonUserLibraryStore, PeerUserLibraryStore, ServerUserLibraryStore } from "@music/sync";
import { describe, expect, it } from "vitest";
import { mergeSettings } from "../settings";
import { invokeCalls, onInvoke } from "../test/tauri";
import { createLocalUserLibraryStore, createUserLibraryStore, LOCAL_USER_ID, userLibraryFile } from "./session";

const server = { host: "h", port: 22, user: "u", hostKey: "k", serverId: "s", serverName: "n", deviceId: "d" };

describe("user library session", () => {
    it("picks the store for the current mode", () => {
        mergeSettings({ server: null, peer: false });
        expect(createUserLibraryStore()).toBeInstanceOf(LocalJsonUserLibraryStore);
        mergeSettings({ peer: true });
        expect(createUserLibraryStore()).toBeInstanceOf(PeerUserLibraryStore);
        mergeSettings({ server, peer: false });
        const store = createUserLibraryStore();
        expect(store).toBeInstanceOf(ServerUserLibraryStore);
        expect(store.userId).toBe("s");
        expect(createLocalUserLibraryStore().userId).toBe(LOCAL_USER_ID);
        mergeSettings({ server: null });
    });

    it("reads and writes the library file through Tauri", async () => {
        onInvoke("read_user_library", "{}");
        onInvoke("write_user_library", null);
        expect(await userLibraryFile.read("local")).toBe("{}");
        await userLibraryFile.write("local", "x");
        expect(invokeCalls("write_user_library")).toEqual([{ userId: "local", contents: "x" }]);
    });
});
