import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLibraryStore } from "../../stores/library-store";
import { scrollToSettingsSection, useSettingsNavStore } from "../../stores/ui-store";
import { resetStore } from "../../test/fixtures";
import { SettingsPage } from "./SettingsPage";

// Each section has its own tests; here they're just blocks to scroll past.
vi.mock("./ServerSection", () => ({ ServerSection: () => <section id="settings-section-server" /> }));
vi.mock("./PeerSection", () => ({ PeerSection: () => <section id="settings-section-devices" /> }));
vi.mock("./IdleModeSection", () => ({ IdleModeSection: () => <section id="settings-section-player" /> }));
vi.mock("./VisualizerSection", () => ({ VisualizerSection: () => <section id="settings-section-visualizer" /> }));
vi.mock("./EqualizerSection", () => ({ EqualizerSection: () => <section id="settings-section-equalizer" /> }));
vi.mock("./SpotifySection", () => ({ SpotifySection: () => <section id="settings-section-spotify" /> }));

const ORDER = ["music-folder", "server", "devices", "player", "visualizer", "equalizer", "spotify"];
/** How far each section's top sits below the page's top, given a scroll offset. */
let scrollTop = 0;
const sectionTop = (id: string) => ORDER.indexOf(id) * 500 - scrollTop;

let scrollIntoView: ReturnType<typeof vi.fn>;
beforeEach(() => {
    resetStore(useLibraryStore);
    resetStore(useSettingsNavStore);
    scrollTop = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => (cb(0), 1));
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const top = this.id.startsWith("settings-section-") ? sectionTop(this.id.slice("settings-section-".length)) : 0;
        return { top, left: 0, width: 800, height: 500, right: 800, bottom: top + 500, x: 0, y: top, toJSON() {} } as DOMRect;
    });
    vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => scrollTop);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(3500);
    scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView as never;
});
afterEach(() => vi.restoreAllMocks());

const active = () => useSettingsNavStore.getState().activeSection;
const page = () => document.querySelector(".page")!;
const scrollTo = (top: number) => {
    scrollTop = top;
    fireEvent.scroll(page());
};

describe("SettingsPage", () => {
    it("picks a music folder", async () => {
        const selectMusicFolder = vi.fn(async () => {});
        useLibraryStore.setState({ selectMusicFolder });
        render(<SettingsPage />);
        expect(screen.getByText("No folder selected")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Select folder" }));
        expect(selectMusicFolder).toHaveBeenCalled();
        act(() => useLibraryStore.setState({ musicFolder: "/home/me/Music" }));
        expect(screen.getByText("/home/me/Music")).toHaveAttribute("title", "/home/me/Music");
        expect(screen.getByRole("button", { name: "Change folder" })).toBeInTheDocument();
        expect(screen.queryByText(/Not in use right now/)).toBeNull();
        act(() => useLibraryStore.setState({ source: "server" } as never));
        expect(screen.getByText(/Not in use right now/)).toBeInTheDocument();
    });

    it("starts at the top section and highlights the one scrolled to", () => {
        useSettingsNavStore.setState({ activeSection: "spotify" });
        render(<SettingsPage />);
        expect(active()).toBe("music-folder");
        // A section counts once its top is within 80px of the page's top.
        scrollTo(500 - 81);
        expect(active()).toBe("music-folder");
        scrollTo(500 - 80);
        expect(active()).toBe("server");
        scrollTo(1500);
        expect(active()).toBe("player");
    });

    it("counts the bottom of the page as the last section", () => {
        render(<SettingsPage />);
        scrollTo(3500 - 600 - 1);
        expect(active()).toBe("spotify");
    });

    it("scrolls to a section picked in the sidebar without stepping through the others", () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        render(<SettingsPage />);
        act(() => scrollToSettingsSection("visualizer"));
        expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
        expect(scrollIntoView.mock.contexts[0]).toBe(document.getElementById("settings-section-visualizer"));
        // Passing the server section on the way doesn't highlight it.
        scrollTo(500);
        expect(active()).toBe("visualizer");
        // Once the scroll ends, scrolling updates the highlight again.
        fireEvent(page(), new Event("scrollend"));
        scrollTo(1000);
        expect(active()).toBe("devices");
        vi.useRealTimers();
    });

    it("gives up waiting for the scroll to end after a second", () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        render(<SettingsPage />);
        act(() => scrollToSettingsSection("spotify"));
        scrollTo(500);
        expect(active()).toBe("spotify");
        act(() => vi.advanceTimersByTime(1000));
        scrollTo(500);
        expect(active()).toBe("server");
        vi.useRealTimers();
    });

    it("ignores a request for a section that isn't on the page", () => {
        render(<SettingsPage />);
        document.getElementById("settings-section-player")!.remove();
        act(() => scrollToSettingsSection("player"));
        expect(scrollIntoView).not.toHaveBeenCalled();
        scrollTo(500);
        expect(active()).toBe("server");
    });

    it("forgets the scroll request when closed", () => {
        const { unmount } = render(<SettingsPage />);
        act(() => scrollToSettingsSection("player"));
        unmount();
        expect(useSettingsNavStore.getState().scrollRequest).toBeNull();
    });
});
