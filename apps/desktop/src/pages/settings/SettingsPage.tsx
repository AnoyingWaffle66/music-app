import { FolderIcon } from "../../components/icons/icons";
import { useLibraryStore } from "../../stores/library-store";
import { IdleModeSection } from "./IdleModeSection";
import { SpotifySection } from "./SpotifySection";
import { VisualizerSection } from "./VisualizerSection";
import "../pages.css";
import "./settings.css";

export function SettingsPage() {
    const musicFolder = useLibraryStore(state => state.musicFolder);
    const selectMusicFolder = useLibraryStore(state => state.selectMusicFolder);

    return (
        <div className="page page--scroll">
            <header className="page__header">
                <h1 className="page__title">Settings</h1>
            </header>

            <section className="settings-card">
                <h2 className="settings-card__title">Music folder</h2>
                <p className="settings-card__text">
                    Your library is read from this folder, and downloads are saved into it.
                </p>
                <div className="settings-row">
                    <code className="settings-row__value" title={musicFolder ?? undefined}>
                        {musicFolder ?? "No folder selected"}
                    </code>
                    <button
                        className="button button--secondary page__icon-button"
                        onClick={() => void selectMusicFolder()}
                    >
                        <FolderIcon />
                        {musicFolder ? "Change folder" : "Select folder"}
                    </button>
                </div>
            </section>

            <IdleModeSection />

            <VisualizerSection />

            <SpotifySection />
        </div>
    );
}
