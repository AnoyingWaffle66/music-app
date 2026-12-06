import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerDevice } from "../../peer/peer-session";
import { usePeerSession } from "../../peer/peer-session";
import { useDialogStore, useToastStore } from "../../stores/ui-store";
import { answer } from "../../test/dialogs";
import { resetStore } from "../../test/fixtures";
import { sessionMock } from "../../test/session-mock";
import { PeerSection } from "./PeerSection";

vi.mock("../../server/server-session", async () => (await import("../../test/session-mock")).sessionMock.module);
const peer = vi.hoisted(() => ({
    addPeerAddress: vi.fn(async (_a: string) => true),
    allowThroughFirewall: vi.fn(async () => true),
    checkFirewall: vi.fn(async () => {}),
    closePairing: vi.fn(async () => {}),
    finishMove: vi.fn(async () => {}),
    joinPeerLibrary: vi.fn(async (_a: string, _c: string) => true),
    leavePeerSync: vi.fn(async () => true),
    openPairing: vi.fn(async () => {}),
    refreshPeerStatus: vi.fn(async () => {}),
    removePeerAddress: vi.fn(async (_a: string) => {}),
    removePeerDevice: vi.fn(async (_id: string) => {}),
    renamePeerDevice: vi.fn(async (_n: string) => true),
    startPeerSync: vi.fn(async () => true),
    watchPairableDevices: vi.fn(() => () => {}),
}));
vi.mock("../../peer/peer-session", async importOriginal => ({ ...(await importOriginal<typeof import("../../peer/peer-session")>()), ...peer }));
const moveToServer = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));
vi.mock("../../peer/move-to-server", () => ({ moveToServer }));

const toast = () => useToastStore.getState().toasts[0]?.message;
const NOW = Date.parse("2026-06-10T12:00:00Z");
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

function device(fields: Partial<PeerDevice>): PeerDevice {
    return { id: "x", name: "Device", thisDevice: false, online: false, lastSyncAt: null, error: null, ...fields } as PeerDevice;
}

const status = (fields: Record<string, unknown> = {}) => ({
    enabled: true,
    devices: [device({ id: "me", name: "Desk", thisDevice: true })],
    pairingCode: null,
    addresses: ["192.168.1.5:47821"],
    port: 47821,
    manualAddresses: [],
    movedToServer: null,
    ...fields,
});
const setPeer = (state: Record<string, unknown>) => act(() => usePeerSession.setState(state as never));

beforeEach(() => {
    sessionMock.reset();
    resetStore(usePeerSession);
    resetStore(useToastStore);
    Object.values(peer).forEach(fn => fn.mockClear());
    moveToServer.mockClear();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => vi.restoreAllMocks());

describe("PeerSection before syncing", () => {
    it("starts a library here", async () => {
        render(<PeerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Start syncing" }));
        expect(peer.startPeerSync).toHaveBeenCalled();
        await vi.waitFor(() => expect(toast()).toBe("Syncing is on. Add a device next."));
        // Only checks the firewall once it's listening.
        expect(peer.checkFirewall).not.toHaveBeenCalled();
    });

    it("says nothing when starting fails, and disables the buttons while busy", async () => {
        peer.startPeerSync.mockResolvedValueOnce(false);
        render(<PeerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Start syncing" }));
        await act(async () => {});
        expect(toast()).toBeUndefined();
        setPeer({ busy: true, error: "Couldn't start" });
        expect(screen.getByRole("button", { name: "Start syncing" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Join another device…" })).toBeDisabled();
        expect(screen.getByText("Couldn't start")).toBeInTheDocument();
    });

    it("joins another device by picking it and typing its code", async () => {
        usePeerSession.setState({ pairable: [{ deviceId: "p1", name: "Phone", address: "192.168.1.9:47821" }, { deviceId: "p2", name: "", address: "10.0.0.2:1" }] } as never);
        render(<PeerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Join another device…" }));
        expect(peer.watchPairableDevices).toHaveBeenCalled();
        expect(screen.getByText("Unnamed device")).toBeInTheDocument();
        const join = screen.getByRole("button", { name: "Join" });
        const phone = screen.getByText("Phone").closest("li")!;
        await userEvent.click(within(phone).getByRole("button", { name: "Choose" }));
        expect(within(phone).getByRole("button", { name: "Chosen" })).toBeInTheDocument();
        expect(screen.getByLabelText("Device address")).toHaveValue("192.168.1.9:47821");

        await userEvent.type(screen.getByLabelText("Code"), "abcd-efg");
        expect(join).toBeDisabled();
        await userEvent.type(screen.getByLabelText("Code"), "h");
        expect(screen.getByLabelText("Code")).toHaveValue("ABCD-EFGH");
        await userEvent.click(join);
        expect(peer.joinPeerLibrary).toHaveBeenCalledWith("192.168.1.9:47821", "ABCD-EFGH");
    });

    it("joins by a typed address, but not while busy", async () => {
        render(<PeerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Join another device…" }));
        expect(screen.getByLabelText("Device address")).toHaveAttribute("placeholder", "e.g. 192.168.1.20:47821");
        await userEvent.type(screen.getByLabelText("Device address"), "10.0.0.3:5");
        await userEvent.type(screen.getByLabelText("Code"), "ABCDEFGH");
        setPeer({ busy: true });
        expect(screen.getByRole("button", { name: "Joining…" })).toBeDisabled();
        fireEvent.submit(screen.getByLabelText("Code").closest("form")!);
        expect(peer.joinPeerLibrary).not.toHaveBeenCalled();
    });

    it("isn't offered while this device uses a server", () => {
        sessionMock.module.useServerSession.setState({ connection: {} } as never);
        usePeerSession.setState({ status: status({ enabled: false }), firewall: { blocked: true } } as never);
        render(<PeerSection />);
        expect(screen.getByText(/Not available while this device uses a server/)).toBeInTheDocument();
        expect(screen.queryByText(/Windows Firewall/)).toBeNull();
        expect(peer.checkFirewall).not.toHaveBeenCalled();
    });
});

describe("PeerSection firewall", () => {
    it("checks once listening, and again when the window gets focus", async () => {
        usePeerSession.setState({ status: status({ enabled: false }) } as never);
        const { unmount } = render(<PeerSection />);
        expect(peer.checkFirewall).toHaveBeenCalledTimes(1);
        fireEvent.focus(window);
        expect(peer.checkFirewall).toHaveBeenCalledTimes(2);
        unmount();
        fireEvent.focus(window);
        expect(peer.checkFirewall).toHaveBeenCalledTimes(2);
    });

    it("offers to let the other devices through", async () => {
        usePeerSession.setState({ firewall: { blocked: true, publicNetwork: true } } as never);
        render(<PeerSection />);
        expect(screen.getByText(/on this network \(Windows has it set as public\)/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Allow" }));
        await vi.waitFor(() => expect(toast()).toBe("Your other devices can reach this computer now"));
        setPeer({ allowingFirewall: true, firewall: { blocked: true, publicNetwork: false } });
        expect(screen.getByRole("button", { name: "Waiting for Windows…" })).toBeDisabled();
        expect(screen.queryByText(/set as public/)).toBeNull();
    });

    it("says nothing when Windows says no", async () => {
        peer.allowThroughFirewall.mockResolvedValueOnce(false);
        usePeerSession.setState({ firewall: { blocked: true, publicNetwork: false } } as never);
        render(<PeerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Allow" }));
        await act(async () => {});
        expect(toast()).toBeUndefined();
    });

    it("warns about the Windows network question before listening", async () => {
        const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0)");
        vi.resetModules();
        const { PeerSection: Fresh } = await import("./PeerSection");
        render(<Fresh />);
        expect(screen.getByText(/Windows may ask whether Music Player can use the network/)).toBeInTheDocument();
        userAgent.mockRestore();
    });

    it("doesn't mention it elsewhere", () => {
        render(<PeerSection />);
        expect(screen.queryByText(/Windows may ask/)).toBeNull();
    });
});

describe("PeerSection while syncing", () => {
    it("lists devices with when each last synced", () => {
        usePeerSession.setState({
            status: status({
                devices: [
                    device({ id: "me", name: "Desk", thisDevice: true }),
                    device({ id: "a", name: "Phone", online: true, lastSyncAt: ago(5) }),
                    device({ id: "b", name: "Tablet", online: true }),
                    device({ id: "c", name: "Laptop" }),
                    device({ id: "d", name: "Old", lastSyncAt: ago(10), error: "refused" }),
                    device({ id: "e", name: "Work", lastSyncAt: ago(1800) }),
                    device({ id: "f", name: "Car", lastSyncAt: ago(3 * 3600) }),
                    device({ id: "g", name: "Attic", lastSyncAt: ago(2 * 86_400) }),
                ],
            }),
        } as never);
        render(<PeerSection />);
        const meta = (name: string) => screen.getByText(name).closest("li")!.querySelector(".server-devices__meta")!;
        expect(meta("Phone")).toHaveTextContent("Online · synced");
        expect(meta("Tablet")).toHaveTextContent(/^Online$/);
        expect(meta("Laptop")).toHaveTextContent("Not reached yet");
        expect(meta("Old")).toHaveTextContent("Last synced 1 min ago");
        expect(meta("Old")).toHaveAttribute("title", "refused");
        expect(meta("Work")).toHaveTextContent("Last synced 30 min ago");
        expect(meta("Car")).toHaveTextContent("Last synced 3 h ago");
        expect(meta("Attic")).toHaveTextContent("Last synced 2 days ago");
    });

    it("refreshes every ten seconds while shown", () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        usePeerSession.setState({ status: status() } as never);
        const { unmount } = render(<PeerSection />);
        vi.advanceTimersByTime(20_000);
        expect(peer.refreshPeerStatus).toHaveBeenCalledTimes(2);
        unmount();
        vi.advanceTimersByTime(10_000);
        expect(peer.refreshPeerStatus).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
    });

    it("shows songs arriving and a move to a server", () => {
        usePeerSession.setState({ status: status({ movedToServer: { host: "box", at: ago(0) } }), receiving: { done: 2, total: 10 } } as never);
        render(<PeerSection />);
        expect(screen.getByText("Getting songs from your other devices: 3 of 10")).toBeInTheDocument();
        expect(screen.getByText(/This library moved to a server \(box\)/)).toBeInTheDocument();
    });

    it("renames this device", async () => {
        usePeerSession.setState({ status: status() } as never);
        render(<PeerSection />);
        const name = screen.getByRole("textbox", { name: "This device's name" });
        await userEvent.type(name, " PC");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(peer.renamePeerDevice).toHaveBeenCalledWith("Desk PC");
        await vi.waitFor(() => expect(toast()).toBe("Device renamed"));

        peer.renamePeerDevice.mockResolvedValueOnce(false);
        resetStore(useToastStore);
        await userEvent.type(name, "2");
        fireEvent.submit(name.closest("form")!);
        await act(async () => {});
        expect(toast()).toBeUndefined();

        // The saved name replaces what's typed, and an unchanged one isn't sent.
        setPeer({ status: status({ devices: [device({ id: "me", name: "Desk PC2", thisDevice: true })] }) });
        expect(name).toHaveValue("Desk PC2");
        fireEvent.submit(name.closest("form")!);
        expect(peer.renamePeerDevice).toHaveBeenCalledTimes(2);
    });

    it("removes another device after asking", async () => {
        usePeerSession.setState({ status: status({ devices: [device({ id: "a", name: "Phone" })] }) } as never);
        render(<PeerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Remove" }));
        expect((await answer(false)).title).toBe("Remove “Phone”?");
        expect(peer.removePeerDevice).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole("button", { name: "Remove" }));
        await answer(true);
        await vi.waitFor(() => expect(toast()).toBe("Removed “Phone”"));
        expect(peer.removePeerDevice).toHaveBeenCalledWith("a");
    });

    it("shows a pairing code with this computer's address, closing it when done or left", async () => {
        usePeerSession.setState({ status: status() } as never);
        const { unmount } = render(<PeerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Add a device…" }));
        expect(peer.openPairing).toHaveBeenCalled();
        setPeer({ status: status({ pairingCode: "ABCD-EFGH" }) });
        expect(screen.getByLabelText("Pairing code")).toHaveTextContent("ABCD-EFGH");
        expect(screen.getByText(/This computer's address: 192\.168\.1\.5:47821\./)).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Done" }));
        expect(peer.closePairing).toHaveBeenCalledTimes(1);
        unmount();
        expect(peer.closePairing).toHaveBeenCalledTimes(2);
    });

    it("falls back to the port without a known address", () => {
        usePeerSession.setState({ status: status({ pairingCode: "X", addresses: [] }) } as never);
        render(<PeerSection />);
        expect(screen.getByText(/This computer's address: port 47821\./)).toBeInTheDocument();
        expect(screen.getByText(/This computer's: port 47821\./)).toBeInTheDocument();
    });

    it("adds and removes typed addresses", async () => {
        usePeerSession.setState({ status: status({ manualAddresses: ["10.0.0.7:1"] }) } as never);
        render(<PeerSection />);
        await userEvent.click(screen.getByText("Devices can't find each other?"));
        const saved = screen.getByText("10.0.0.7:1").closest("li")!;
        await userEvent.click(within(saved).getByRole("button", { name: "Remove" }));
        expect(peer.removePeerAddress).toHaveBeenCalledWith("10.0.0.7:1");

        const input = screen.getByPlaceholderText("e.g. 192.168.1.30:47821");
        expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
        fireEvent.submit(input.closest("form")!);
        expect(peer.addPeerAddress).not.toHaveBeenCalled();
        await userEvent.type(input, "10.0.0.8:2");
        peer.addPeerAddress.mockResolvedValueOnce(false);
        await userEvent.click(screen.getByRole("button", { name: "Add" }));
        // Kept for another try after a failure.
        expect(input).toHaveValue("10.0.0.8:2");
        await userEvent.click(screen.getByRole("button", { name: "Add" }));
        await vi.waitFor(() => expect(input).toHaveValue(""));
        expect(peer.addPeerAddress).toHaveBeenLastCalledWith("10.0.0.8:2");
    });

    it("stops syncing after asking", async () => {
        usePeerSession.setState({ status: status() } as never);
        render(<PeerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Stop syncing…" }));
        expect((await answer(false)).title).toBe("Stop syncing with your other devices?");
        expect(peer.leavePeerSync).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole("button", { name: "Stop syncing…" }));
        await answer(true);
        await vi.waitFor(() => expect(toast()).toBe("Stopped syncing"));

        peer.leavePeerSync.mockResolvedValueOnce(false);
        resetStore(useToastStore);
        await userEvent.click(screen.getByRole("button", { name: "Stop syncing…" }));
        await answer(true);
        await act(async () => {});
        expect(toast()).toBeUndefined();
    });
});

describe("PeerSection after moving to a server", () => {
    it("tells the devices that haven't heard yet, until stopped", async () => {
        sessionMock.module.useServerSession.setState({ connection: {} } as never);
        usePeerSession.setState({
            status: status({
                movedToServer: { host: "box", at: ago(100) },
                devices: [
                    device({ id: "me", name: "Desk", thisDevice: true }),
                    device({ id: "a", name: "Phone", lastSyncAt: ago(50) }),
                    device({ id: "b", name: "Tablet", lastSyncAt: ago(500) }),
                    device({ id: "c", name: "Laptop" }),
                ],
            }),
        } as never);
        render(<PeerSection />);
        expect(screen.getByText(/still waiting for Tablet, Laptop\./)).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Stop telling them" }));
        await vi.waitFor(() => expect(toast()).toBe("Stopped"));
        expect(peer.finishMove).toHaveBeenCalled();

        setPeer({ status: status({ movedToServer: { host: "box", at: ago(100) }, devices: [device({ id: "me", thisDevice: true })] }) });
        expect(screen.getByText(/so they can join it\.$/)).toBeInTheDocument();
    });
});

describe("MoveToServer", () => {
    const field = (name: string) => screen.getByLabelText(name);

    beforeEach(() => {
        usePeerSession.setState({ status: status() } as never);
    });

    async function fill() {
        render(<PeerSection />);
        await userEvent.click(screen.getByText("Move this library to a server"));
        await userEvent.type(field("Address"), "box");
        await userEvent.type(field("Username"), "me");
        await userEvent.type(field("Password"), "pw");
    }

    it("moves the library after asking, forgetting the password after", async () => {
        await fill();
        await userEvent.click(screen.getByRole("button", { name: "Move to the server" }));
        expect((await answer(true)).title).toBe("Move this library to a server?");
        await vi.waitFor(() => expect(moveToServer).toHaveBeenCalledWith("box", "me", "pw", 22));
        await vi.waitFor(() => expect(field("Password")).toHaveValue(""));
    });

    it("does nothing when not confirmed, and keeps the password when it fails", async () => {
        await fill();
        await userEvent.click(screen.getByRole("button", { name: "Move to the server" }));
        await answer(false);
        expect(moveToServer).not.toHaveBeenCalled();
        moveToServer.mockResolvedValueOnce(false);
        await userEvent.click(screen.getByRole("button", { name: "Move to the server" }));
        await answer(true);
        await vi.waitFor(() => expect(moveToServer).toHaveBeenCalled());
        expect(field("Password")).toHaveValue("pw");
    });

    it("needs a valid port, and shows the step and errors", async () => {
        await fill();
        for (const port of ["0", "65536", "1.5"]) {
            fireEvent.change(field("SSH port"), { target: { value: port } });
            expect(screen.getByRole("button", { name: "Move to the server" })).toBeDisabled();
        }
        fireEvent.submit(field("Address").closest("form")!);
        expect(useDialogStore.getState().dialog).toBeNull();

        act(() => sessionMock.module.useServerSession.setState({ setup: { phase: "working", step: "upload" } as never }));
        expect(screen.getByRole("button", { name: "Moving…" })).toBeDisabled();
        expect(screen.getByText("step:upload")).toBeInTheDocument();
        act(() => sessionMock.module.useServerSession.setState({ setup: { phase: "error", message: "Login failed" } as never }));
        expect(screen.getByText("Login failed")).toBeInTheDocument();
    });
});
