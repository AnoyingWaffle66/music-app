import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePeerSession } from "../../peer/peer-session";
import { useRemovalStore } from "../../server/remove-server";
import { loadSettings } from "../../settings";
import { useSyncStore } from "../../server/sync";
import { useDialogStore, useToastStore } from "../../stores/ui-store";
import { answer } from "../../test/dialogs";
import { resetStore } from "../../test/fixtures";
import { sessionMock } from "../../test/session-mock";
import { onInvoke } from "../../test/tauri";
import { RemoveServerButton } from "./RemoveServer";
import { ServerSection } from "./ServerSection";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);
const removeServer = vi.hoisted(() => vi.fn(async (_choice: string) => true));
vi.mock("../../server/remove-server", async importOriginal => ({
    ...(await importOriginal<typeof import("../../server/remove-server")>()),
    removeServer,
}));

const session = sessionMock.module;
const setSession = (state: Record<string, unknown>) => act(() => session.useServerSession.setState(state as never));
const toast = () => useToastStore.getState().toasts[0]?.message;
const connection = { host: "box", port: 22, user: "me", hostKey: "k", serverId: "srv", serverName: "Home", deviceId: "d1" };
const info = { version: "1.2.0", libraryPath: "/home/me/Music", freeSpaceBytes: 5 * 1024 ** 3, canConvertSongs: true, boot: { dataDir: "/home/me/.music-server/data" } };
const cache = { files: 3, bytes: 1536, pinnedFiles: 2, pinnedBytes: 150 * 1024 ** 2 };

beforeEach(() => {
    sessionMock.reset();
    resetStore(usePeerSession);
    resetStore(useRemovalStore);
    resetStore(useSyncStore);
    resetStore(useToastStore);
    removeServer.mockClear();
    onInvoke("ssh_can_install", true);
});
afterEach(() => vi.restoreAllMocks());

describe("ServerSection setup", () => {
    const field = (name: string) => screen.getByLabelText(name);

    it("sets a server up from an SSH login, forgetting the password after", async () => {
        render(<ServerSection />);
        const submit = screen.getByRole("button", { name: "Set up server" });
        expect(submit).toBeDisabled();
        await userEvent.type(field("Address"), "box");
        await userEvent.type(field("Username"), "me");
        await userEvent.type(field("Password"), "pw");
        await userEvent.click(screen.getByText("More"));
        await userEvent.clear(field("SSH port"));
        await userEvent.type(field("SSH port"), "2222");
        await userEvent.click(submit);
        expect(session.setUpServer).toHaveBeenCalledWith("box", "me", "pw", 2222);
        expect(field("Password")).toHaveValue("");
    });

    it("keeps the password when setup fails, and refuses a bad port", async () => {
        session.setUpServer.mockResolvedValueOnce(false);
        render(<ServerSection />);
        await userEvent.type(field("Address"), "box");
        await userEvent.type(field("Username"), "me");
        await userEvent.type(field("Password"), "pw");
        await userEvent.click(screen.getByRole("button", { name: "Set up server" }));
        expect(field("Password")).toHaveValue("pw");

        for (const port of ["0", "70000", "x"]) {
            fireEvent.change(field("SSH port"), { target: { value: port } });
            expect(screen.getByRole("button", { name: "Set up server" })).toBeDisabled();
        }
        // Enter in a field doesn't get around the disabled button.
        fireEvent.submit(field("Address").closest("form")!);
        expect(session.setUpServer).toHaveBeenCalledTimes(1);
    });

    it("shows the step while working", () => {
        session.useServerSession.setState({ setup: { phase: "working", step: "installing" } as never });
        render(<ServerSection />);
        expect(screen.getByRole("button", { name: "Setting up…" })).toBeDisabled();
        expect(screen.getByText("step:installing")).toBeInTheDocument();
        expect(field("Address")).toBeDisabled();
    });

    it("says when this copy can't install a server", async () => {
        onInvoke("ssh_can_install", false);
        render(<ServerSection />);
        expect(await screen.findByText(/doesn't include the server program/)).toBeInTheDocument();
    });

    it("ignores a failed install check", async () => {
        onInvoke("ssh_can_install", () => Promise.reject(new Error("no")));
        render(<ServerSection />);
        await act(async () => {});
        expect(screen.queryByText(/doesn't include the server program/)).toBeNull();
    });

    it("explains how to add this device's key, and copies the command", async () => {
        const writeText = vi.fn(async () => {});
        Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
        session.useServerSession.setState({ setup: { phase: "error", message: "Key needed", publicKey: "ssh-ed25519 AAA" } as never });
        render(<ServerSection />);
        expect(screen.getByText("Key needed")).toBeInTheDocument();
        const command = "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo 'ssh-ed25519 AAA' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys";
        expect(screen.getByText(command)).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Copy command" }));
        expect(writeText).toHaveBeenCalledWith(command);
        expect(toast()).toBe("Command copied");

        writeText.mockRejectedValueOnce(new Error("denied"));
        await userEvent.click(screen.getByRole("button", { name: "Copy command" }));
        expect(toast()).toBe("Couldn't copy. Select the command and copy it instead.");
    });

    it("shows a setup error without key help", () => {
        session.useServerSession.setState({ setup: { phase: "error", message: "Wrong password" } as never });
        render(<ServerSection />);
        expect(screen.getByText("Wrong password")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
    });

    it("points to Sync devices while syncing directly with other devices", () => {
        usePeerSession.setState({ status: { enabled: true } as never });
        render(<ServerSection />);
        expect(screen.getByText(/syncs with your other devices directly/)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Set up server" })).toBeNull();
    });
});

describe("ServerSection connected", () => {
    const online = (extra: Record<string, unknown> = {}) =>
        session.useServerSession.setState({ connection, status: { kind: "online" }, info, cacheUsage: cache, ...extra } as never);

    it("refreshes the server and shows where it is", () => {
        online({ connection: { ...connection, port: 2200 } });
        render(<ServerSection />);
        expect(session.refreshServer).toHaveBeenCalled();
        expect(session.loadCacheUsage).toHaveBeenCalled();
        expect(screen.getByText("Home")).toBeInTheDocument();
        expect(screen.getByText("me@box:2200 · v1.2.0")).toBeInTheDocument();
        expect(screen.getByText("Everything is in sync.")).toBeInTheDocument();
    });

    it("shows the connection step while connecting", () => {
        session.useServerSession.setState({ connection, status: { kind: "connecting", step: "tunnel" } } as never);
        render(<ServerSection />);
        expect(screen.getByText("step:tunnel")).toBeInTheDocument();
        expect(screen.getByText("me@box")).toBeInTheDocument();
    });

    it("says when it's offline, with a way to try again", async () => {
        session.useServerSession.setState({ connection, status: { kind: "offline", message: "Timed out." }, error: "Sync failed" } as never);
        render(<ServerSection />);
        expect(screen.getByText(/can't be reached/)).toBeInTheDocument();
        expect(screen.getByText("Timed out. Changes sync when it's back.")).toBeInTheDocument();
        expect(screen.getByText("Sync failed")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(session.connectServer).toHaveBeenCalled();
        // No device list or folder change without the server.
        expect(screen.queryByText("Devices")).toBeNull();
        expect(screen.queryByRole("button", { name: "Change…" })).toBeNull();
    });

    it("shows the address when it's neither online nor offline", () => {
        session.useServerSession.setState({ connection, status: { kind: "none" } } as never);
        render(<ServerSection />);
        expect(screen.getByText("me@box Changes sync when it's back.")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("renames this device and removes others", async () => {
        vi.spyOn(Date, "now").mockReturnValue(10 * 86_400_000);
        const ago = (s: number) => 10 * 86_400_000 - s * 1000;
        online({
            devices: [
                { id: "d1", name: "Laptop", current: true, lastSeenAt: ago(0) },
                { id: "d2", name: "Phone", current: false, lastSeenAt: ago(30) },
                { id: "d3", name: "Tablet", current: false, lastSeenAt: ago(600) },
                { id: "d4", name: "Old PC", current: false, lastSeenAt: ago(7200) },
                { id: "d5", name: "Ancient", current: false, lastSeenAt: ago(3 * 86_400) },
            ],
        });
        render(<ServerSection />);
        expect(screen.getByText("Last seen just now")).toBeInTheDocument();
        expect(screen.getByText("Last seen 10 min ago")).toBeInTheDocument();
        expect(screen.getByText("Last seen 2 h ago")).toBeInTheDocument();
        expect(screen.getByText("Last seen 3 days ago")).toBeInTheDocument();

        const name = screen.getByRole("textbox", { name: "This device's name" });
        expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
        await userEvent.clear(name);
        await userEvent.type(name, "  ");
        expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
        await userEvent.type(name, "Desk");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(session.renameThisDevice).toHaveBeenCalledWith("  Desk");
        expect(toast()).toBe("Device renamed");

        // The new name from the server replaces what's typed.
        setSession({ devices: [{ id: "d1", name: "Desk", current: true, lastSeenAt: 0 }, { id: "d2", name: "Phone", current: false, lastSeenAt: ago(30) }] });
        expect(name).toHaveValue("Desk");
        fireEvent.submit(name.closest("form")!);
        expect(session.renameThisDevice).toHaveBeenCalledTimes(1);

        const phone = screen.getByText("Phone").closest("li")!;
        await userEvent.click(within(phone).getByRole("button", { name: "Remove" }));
        expect((await answer(false)).title).toBe("Remove “Phone”?");
        expect(session.removeOtherDevice).not.toHaveBeenCalled();
        await userEvent.click(within(phone).getByRole("button", { name: "Remove" }));
        await answer(true);
        await vi.waitFor(() => expect(toast()).toBe("Removed “Phone”"));
        expect(session.removeOtherDevice).toHaveBeenCalledWith("d2");
    });

    it("says nothing when a rename or removal fails", async () => {
        session.renameThisDevice.mockResolvedValueOnce(false);
        session.removeOtherDevice.mockResolvedValueOnce(false);
        online({ devices: [{ id: "d1", name: "Laptop", current: true, lastSeenAt: 0 }, { id: "d2", name: "Phone", current: false, lastSeenAt: 0 }] });
        render(<ServerSection />);
        await userEvent.type(screen.getByRole("textbox", { name: "This device's name" }), "2");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));
        await userEvent.click(screen.getByRole("button", { name: "Remove" }));
        await answer(true);
        await act(async () => {});
        expect(toast()).toBeUndefined();
    });

    it("lists storage on the server and on this device", async () => {
        online({ library: { libraryPath: "/srv/music", trackCount: 1200 } });
        render(<ServerSection />);
        expect(screen.getByText("/srv/music")).toBeInTheDocument();
        expect(screen.getByText("1,200 songs · 5.0 GB free")).toBeInTheDocument();
        expect(screen.getByText("2 songs · 150 MB")).toBeInTheDocument();
        expect(screen.getByText("3 songs · 1.5 KB (oldest cleared as needed)")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Change…" }));
        await vi.waitFor(() => expect(toast()).toBe("Music folder changed"));
        expect(session.changeServerLibraryDir).toHaveBeenCalled();
    });

    it("waits for the cache numbers, and explains an empty one", () => {
        online({ cacheUsage: null, info: { ...info, freeSpaceBytes: null } });
        const { rerender } = render(<ServerSection />);
        expect(screen.getAllByText("…")).toHaveLength(2);
        // The library path falls back to the server info.
        expect(screen.getByText("/home/me/Music")).toBeInTheDocument();
        setSession({ cacheUsage: { files: 0, bytes: 0, pinnedFiles: 0, pinnedBytes: 0 }, library: { libraryPath: null, trackCount: 1 } });
        rerender(<ServerSection />);
        expect(screen.getByText(/None yet\. Use Download on a playlist/)).toBeInTheDocument();
        expect(screen.getByText("1 song")).toBeInTheDocument();
        expect(screen.getByText("0 songs · 0 B (oldest cleared as needed)")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Clear…" })).toBeNull();
    });

    it("clears the songs saved from playing after asking", async () => {
        online();
        render(<ServerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Clear…" }));
        expect((await answer(false)).title).toBe("Clear songs saved from playing?");
        expect(session.clearSongCache).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole("button", { name: "Clear…" }));
        await answer(true);
        await vi.waitFor(() => expect(toast()).toBe("Cleared songs saved from playing"));

        session.clearSongCache.mockRejectedValueOnce("disk busy");
        await userEvent.click(screen.getByRole("button", { name: "Clear…" }));
        await answer(true);
        await vi.waitFor(() => expect(toast()).toBe("Couldn't clear them: disk busy"));
    });

    it("sets the cache limit and the song quality", async () => {
        online({ info: { ...info, canConvertSongs: false } });
        render(<ServerSection />);
        const limits = screen.getByRole("radiogroup", { name: "Most the songs saved from playing may take" });
        expect(within(limits).getAllByRole("radio").map(r => r.textContent)).toEqual(["Automatic", "256 MB", "512 MB", "1 GB", "2 GB", "5 GB", "10 GB"]);
        expect(screen.getByText("A fifth of the free disk space, between 1 and 10 GB.")).toBeInTheDocument();
        await userEvent.click(within(limits).getByRole("radio", { name: "2 GB" }));
        expect(session.setCacheLimit).toHaveBeenCalledWith(2048);
        expect(screen.getByText("The least recently played are cleared first.")).toBeInTheDocument();
        await userEvent.click(within(limits).getByRole("radio", { name: "Automatic" }));
        expect(session.setCacheLimit).toHaveBeenLastCalledWith(null);

        const quality = screen.getByRole("radiogroup", { name: "Song quality" });
        expect(screen.getByText(/Smaller: songs come at 128 kbps/)).toBeInTheDocument();
        await userEvent.click(within(quality).getByRole("radio", { name: "Smaller" }));
        expect(session.setSongQuality).toHaveBeenCalledWith("small");
        // This server has no ffmpeg.
        expect(screen.getByText(/install ffmpeg on it/)).toBeInTheDocument();
    });

    it("starts the limit and quality from the saved settings", () => {
        expect(loadSettings().cacheLimitMb).toBeNull();
        online();
        render(<ServerSection />);
        expect(screen.getByRole("radio", { name: "Original" })).toHaveAttribute("aria-checked", "true");
    });
});

describe("RemoveServerButton", () => {
    const choose = (title: string) => userEvent.click(screen.getByRole("radio", { name: new RegExp(title) }));

    beforeEach(() => {
        session.useServerSession.setState({ connection, status: { kind: "online" }, info } as never);
    });

    it("asks what happens to what's on the server, then copies back and removes it", async () => {
        render(<RemoveServerButton />);
        await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
        expect(screen.getByRole("radio", { name: /Copy everything back/ })).toBeChecked();
        // The music folder is outside the server's own folder, so it stays.
        expect(screen.getAllByText(/The music in \/home\/me\/Music stays there/)).toHaveLength(2);

        await userEvent.click(screen.getByRole("button", { name: "Remove" }));
        const dialog = await answer(true);
        expect(dialog).toMatchObject({ title: "Delete everything on Home?", destructive: true });
        expect((dialog as { message: string }).message).toContain("the server's data is deleted");
        await vi.waitFor(() => expect(removeServer).toHaveBeenCalledWith("copyBack"));
        expect(toast()).toBe("The server was removed");
    });

    it("deletes the music too when it's kept inside the server's folder", async () => {
        session.useServerSession.setState({ library: { libraryPath: "/home/me/.music-server/music" } } as never);
        render(<RemoveServerButton />);
        await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
        expect(screen.getAllByText(/its data and all the music are deleted/)).toHaveLength(2);
        await choose("Remove it from the server");
        await userEvent.click(screen.getByRole("button", { name: "Remove" }));
        const dialog = (await answer(false)) as { message: string };
        expect(dialog.message).toBe("The music and data on the server are deleted, for every device, without copying them here first. This can't be undone.");
        expect(removeServer).not.toHaveBeenCalled();
    });

    it("words the wipe warning for a music folder that stays", async () => {
        render(<RemoveServerButton />);
        await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
        await choose("Remove it from the server");
        await userEvent.click(screen.getByRole("button", { name: "Remove" }));
        const dialog = (await answer(true)) as { message: string };
        expect(dialog.message).toBe("The server's data is deleted, for every device, without copying it here first. The music in /home/me/Music stays. This can't be undone.");
        await vi.waitFor(() => expect(removeServer).toHaveBeenCalledWith("wipe"));
    });

    it("words the copy-back warning when the music goes too", async () => {
        session.useServerSession.setState({ info: { ...info, libraryPath: "/home/me/.music-server", boot: { dataDir: "/home/me/.music-server/data/" } } } as never);
        render(<RemoveServerButton />);
        await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
        await userEvent.click(screen.getByRole("button", { name: "Remove" }));
        expect(((await answer(false)) as { message: string }).message).toContain("the music and data on the server are deleted");
    });

    it("just disconnects without asking again", async () => {
        session.useServerSession.setState({ connection: null, info: null } as never);
        render(<RemoveServerButton />);
        await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
        await choose("Just disconnect this device");
        await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
        await vi.waitFor(() => expect(removeServer).toHaveBeenCalledWith("leave"));
        expect(useDialogStore.getState().dialog).toBeNull();
        expect(toast()).toBe("This device left the server");
    });

    it("says nothing when removing fails, and shows the error", async () => {
        removeServer.mockResolvedValueOnce(false);
        render(<RemoveServerButton />);
        await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
        await choose("Just disconnect");
        await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
        act(() => useRemovalStore.setState({ phase: "error", message: "No connection" }));
        expect(screen.getByText("No connection")).toBeInTheDocument();
        expect(toast()).toBeUndefined();
        // Cancel closes it and clears the error.
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(useRemovalStore.getState().phase).toBe("idle");
        expect(screen.getByRole("button", { name: "Remove server…" })).toBeInTheDocument();
    });

    it("shows progress while working", async () => {
        render(<RemoveServerButton />);
        await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
        act(() => useRemovalStore.setState({ phase: "working", step: "Copying songs", progress: { done: 2, total: 5 } }));
        expect(screen.getByText("Copying songs 2 of 5")).toBeInTheDocument();
        expect(screen.getByRole("radio", { name: /Copy everything back/ })).toBeDisabled();
        expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
        act(() => useRemovalStore.setState({ phase: "working", step: "Deleting", progress: null }));
        expect(screen.getByText("Deleting")).toBeInTheDocument();
    });
});
