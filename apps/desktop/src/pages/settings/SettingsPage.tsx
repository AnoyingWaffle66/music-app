import { useCallback, useEffect, useRef } from "react";
import { FolderIcon } from "../../components/icons/icons";
import { LibraryScanBars } from "../../components/library-scan/LibraryScanBars";
import { useLibraryScanProgress } from "../../music-library";
import { useLibraryStore } from "../../stores/library-store";
import { notify, setActiveSettingsSection, useSettingsNavStore } from "../../stores/ui-store";
import { IdleModeSection } from "./IdleModeSection";
import { SETTINGS_SECTIONS, settingsSectionDomId, type SettingsSectionId } from "./settings-sections";
import { ServerSection } from "./ServerSection";
import { SpotifySection } from "./SpotifySection";
import { VisualizerSection } from "./VisualizerSection";
import "../pages.css";
import "./settings.css";

/** A section counts as current once its top is this close to the top of the page. */
const ACTIVE_OFFSET_PX = 80;
/** Fallback for when `scrollend` never fires (e.g. the scroll didn't move). */
const PROGRAMMATIC_SCROLL_TIMEOUT_MS = 1000;

/** Highlights the section being viewed, and scrolls to sections picked in the sidebar. */
function useSectionScrollSpy() {
    const containerRef = useRef<HTMLDivElement>(null);
    // True while a sidebar click scrolls the page, so the highlight doesn't step
    // through every section passed on the way.
    const programmaticScroll = useRef(false);
    const frame = useRef(0);

    const updateActive = useCallback(() => {
        const container = containerRef.current;
        if (!container || programmaticScroll.current) return;

        // Short final sections can never reach the top, so the bottom means the last one.
        const atBottom =
            container.scrollTop + container.clientHeight >= container.scrollHeight - 2;
        if (atBottom) {
            setActiveSettingsSection(SETTINGS_SECTIONS[SETTINGS_SECTIONS.length - 1].id);
            return;
        }

        const containerTop = container.getBoundingClientRect().top;
        let active: SettingsSectionId = SETTINGS_SECTIONS[0].id;

        for (const section of SETTINGS_SECTIONS) {
            const el = document.getElementById(settingsSectionDomId(section.id));
            if (el && el.getBoundingClientRect().top - containerTop <= ACTIVE_OFFSET_PX) {
                active = section.id;
            }
        }

        setActiveSettingsSection(active);
    }, []);

    const onScroll = useCallback(() => {
        cancelAnimationFrame(frame.current);
        frame.current = requestAnimationFrame(updateActive);
    }, [updateActive]);

    // Start at the top section each time the page opens, and don't carry an old
    // scroll request into the next visit.
    useEffect(() => {
        setActiveSettingsSection(SETTINGS_SECTIONS[0].id);
        return () => {
            cancelAnimationFrame(frame.current);
            useSettingsNavStore.setState({ scrollRequest: null });
        };
    }, []);

    const scrollRequest = useSettingsNavStore(state => state.scrollRequest);

    useEffect(() => {
        const container = containerRef.current;
        if (!scrollRequest || !container) return;

        const el = document.getElementById(settingsSectionDomId(scrollRequest.id));
        if (!el) return;

        programmaticScroll.current = true;

        const finish = () => {
            programmaticScroll.current = false;
            container.removeEventListener("scrollend", finish);
            clearTimeout(timeout);
        };
        const timeout = setTimeout(finish, PROGRAMMATIC_SCROLL_TIMEOUT_MS);

        container.addEventListener("scrollend", finish);
        el.scrollIntoView({ behavior: "smooth", block: "start" });

        return finish;
    }, [scrollRequest]);

    return { containerRef, onScroll };
}

export function SettingsPage() {
    const musicFolder = useLibraryStore(state => state.musicFolder);
    const selectMusicFolder = useLibraryStore(state => state.selectMusicFolder);
    const fromServer = useLibraryStore(state => state.source === "server");
    const loadingLibrary = useLibraryStore(state => state.status === "scanning");
    const scanningFolder = useLibraryScanProgress(state => state.local !== null);
    const scanning = loadingLibrary || scanningFolder;
    const { containerRef, onScroll } = useSectionScrollSpy();

    const rescanMusicFolder = async () => {
        try {
            await useLibraryStore.getState().refresh(true);
            notify("Music folder rescanned");
        } catch (error) {
            notify(`Couldn't rescan the music folder: ${error}`);
        }
    };

    return (
        <div className="page page--scroll" ref={containerRef} onScroll={onScroll}>
            <header className="page__header">
                <h1 className="page__title">Settings</h1>
            </header>

            <section className="settings-card" id={settingsSectionDomId("music-folder")}>
                <h2 className="settings-card__title">Music folder</h2>
                <p className="settings-card__text">
                    Your library is read from this folder, and downloads are saved into it.
                </p>
                {fromServer && (
                    <p className="settings-card__text settings-card__text--muted">
                        Your library also includes songs from your server.
                    </p>
                )}
                <div className="settings-row">
                    <code className="settings-row__value" title={musicFolder ?? undefined}>
                        {musicFolder ?? "No folder selected"}
                    </code>
                    <button
                        className="button button--secondary page__icon-button"
                        disabled={scanning}
                        onClick={() => void selectMusicFolder()}
                    >
                        <FolderIcon />
                        {musicFolder ? "Change folder" : "Select folder"}
                    </button>
                    <button
                        className="button button--secondary"
                        disabled={!musicFolder || scanning}
                        onClick={() => void rescanMusicFolder()}
                    >
                        Re-scan
                    </button>
                </div>
                <LibraryScanBars />
            </section>

            <ServerSection />

            <IdleModeSection />

            <VisualizerSection />

            <SpotifySection />
        </div>
    );
}
