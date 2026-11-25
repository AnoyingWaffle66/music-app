
import { useEffect, useState, useSyncExternalStore } from "react";
import Slider from "rc-slider";
import { open } from "@tauri-apps/plugin-dialog";

import { PlaybackState } from "./enums/PlaybackState";
import { PlaybackButton } from "./components/playback-button/PlaybackButton";
import { PlaybackProgressDisplay } from "./components/playback-progress/PlaybackProgressDisplay";
import { Queue } from "./components/queue/queue";
import { PlaybackControllerDesktop } from "./playback-controller";
import { scanMusicFolder } from "./music-library";
import { loadSettings, mergeSettings } from "./settings";

import "./App.css";
import "rc-slider/assets/index.css";

function App() {
    const [playbackController] = useState(
        () => new PlaybackControllerDesktop()
    );
    const [initialized, setInitialized] = useState(false);

    const playback = useSyncExternalStore(
        playbackController.subscribe,
        playbackController.getSnapshot
    );

    useEffect(() => {
        async function restore() {
            const settings = loadSettings();

            await playbackController.setVolume(settings.volume);

            if (settings.musicFolder) {
                try {
                    const tracks = await scanMusicFolder(settings.musicFolder);

                    playbackController.setQueue(tracks);

                    if (settings.currentTrackUri) {
                        const index = tracks.findIndex(
                            track => track.uri === settings.currentTrackUri
                        );

                        if (index >= 0) {
                            await playbackController.selectTrack(index);
                            await playbackController.seek(settings.positionSeconds);
                        }
                    }
                } catch (error) {
                    console.error(`Failed to restore music folder: ${error}`);
                }
            }

            setInitialized(true);
        }

        restore();
    }, []);

    useEffect(() => {
        if (!initialized) return;

        const track = playbackController.queue.getCurrentTrack();

        if (!track) return;

        // Persist position on every position change, which covers both the
        // 100 ms polling ticks and explicit seeks / track changes.
        mergeSettings({
            currentTrackUri: track.uri,
            positionSeconds: playback.position,
        });
    }, [playback.position, initialized]);

    const currentTrack = playbackController.queue.getCurrentTrack();
    const tracks = playbackController.queue.getTracks();
    const currentIndex = playbackController.queue.getCurrentIndex();

    async function selectMusicFolder() {
        try {
            const folder = await open({
                directory: true,
                multiple: false
            });

            if (!folder || Array.isArray(folder)) return;

            const tracks = await scanMusicFolder(folder);

            playbackController.setQueue(tracks);

            mergeSettings({ musicFolder: folder });

            console.log(`Loaded ${tracks.length} tracks`);
        } catch (error) {
            console.error(String(error));
        }
    }

    async function handlePlaybackButton() {
        switch (playback.state) {
            case PlaybackState.PLAYING:
                await playbackController.pause();

                mergeSettings({
                    positionSeconds: playback.position,
                    currentTrackUri:
                        playbackController.queue.getCurrentTrack()?.uri ??
                        null,
                });

                break;

            case PlaybackState.PAUSED:
                void playbackController.resume();
                break;

            case PlaybackState.STOPPED:
                void playbackController.play();
                break;
        }
    }

    if (!initialized) return null;

    return (
        <main className="container">
            <div className="player">
                <section className="now-playing">
                    <div className="now-playing__header">
                        <h1>Now Playing</h1>
                    </div>

                    <div className="now-playing__track">
                        <div className="now-playing__artwork">
                            <svg viewBox="0 0 100 100">
                                <defs>
                                    <linearGradient
                                        id="artGradient"
                                        x1="0"
                                        y1="0"
                                        x2="1"
                                        y2="1"
                                    >
                                        <stop offset="0%" stopColor="#253d83" />
                                        <stop offset="100%" stopColor="#111b3e" />
                                    </linearGradient>
                                </defs>

                                <rect
                                    width="100"
                                    height="100"
                                    rx="12"
                                    fill="url(#artGradient)"
                                />

                                {Array.from({ length: 9 }).map((_, i) => (
                                    <rect
                                        key={i}
                                        x={22 + i * 7}
                                        y={25 + (i % 3) * 3}
                                        width="4"
                                        height={50 - (i % 3) * 6}
                                        fill="#38bdf8"
                                        opacity="0.65"
                                    />
                                ))}
                            </svg>
                        </div>

                        <div className="now-playing__metadata">
                            <div className="now-playing__title">
                                {currentTrack?.title ?? "Nothing playing"}
                            </div>

                            <div className="now-playing__artist">
                                {currentTrack?.artist ?? "Unknown Artist"}
                            </div>

                            <div className="now-playing__count">
                                {currentTrack
                                    ? `${currentIndex + 1} of ${tracks.length} tracks`
                                    : `${tracks.length} tracks in queue`}
                            </div>
                        </div>
                    </div>
                </section>

                <PlaybackProgressDisplay
                    position={playback.position}
                    duration={playback.duration}
                    onSeek={(position) => {
                        playbackController.previewPosition(position);
                    }}
                    onSeekComplete={(position) => {
                        void playbackController.seek(position);
                        mergeSettings({ positionSeconds: position });
                    }}
                />

                <div className="player-controls">
                    <div className="player-controls__left">
                        <button
                            className="icon-button"
                            onClick={selectMusicFolder}
                            title="Select music folder"
                            aria-label="Select music folder"
                        >
                            <svg viewBox="0 0 24 24">
                                <path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                            </svg>
                        </button>
                    </div>

                    <div className="player-controls__center">
                        <button
                            className={`icon-button repeat-button ${
                                playback.looping ? "active" : ""
                            }`}
                            onClick={() => {
                                playbackController.setLooping(!playback.looping);
                            }}
                            title="Toggle repeat"
                            aria-label="Toggle repeat"
                            aria-pressed={playback.looping}
                        >
                            <svg viewBox="0 0 24 24">
                                <path d="M17 2l4 4-4 4" />
                                <path d="M3 11V9a3 3 0 0 1 3-3h15" />
                                <path d="M7 22l-4-4 4-4" />
                                <path d="M21 13v2a3 3 0 0 1-3 3H3" />
                            </svg>
                        </button>

                        <button
                            className="icon-button"
                            onClick={() => void playbackController.previous()}
                            disabled={tracks.length === 0}
                            title="Previous track"
                            aria-label="Previous track"
                        >
                            <svg viewBox="0 0 24 24">
                                <path d="M6 5v14" />
                                <path d="M19 5L8 12l11 7z" />
                            </svg>
                        </button>

                        <PlaybackButton
                            state={playback.state}
                            onClick={handlePlaybackButton}
                        />

                        <button
                            className="icon-button"
                            onClick={() => void playbackController.next()}
                            disabled={tracks.length === 0}
                            title="Next track"
                            aria-label="Next track"
                        >
                            <svg viewBox="0 0 24 24">
                                <path d="M18 5v14" />
                                <path d="M5 5l11 7-11 7z" />
                            </svg>
                        </button>
                    </div>

                    <div className="player-controls__right">
                        <div className="volume-control">
                            <svg viewBox="0 0 24 24">
                                <path d="M11 5L6 9H3v6h3l5 4z" />
                                <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                            </svg>

                            <Slider
                                min={0}
                                max={1}
                                step={0.01}
                                value={playback.volume}
                                onChange={(value) => {
                                    const volume = Number(value);

                                    void playbackController.setVolume(volume);
                                    mergeSettings({ volume });
                                }}
                            />
                        </div>
                    </div>
                </div>

                {playback.status !== "Fine" && (
                    <p className="player-status">
                        {playback.status}
                    </p>
                )}

                <Queue
                    tracks={tracks}
                    currentIndex={currentIndex}
                    onSelect={async (index) => {
                        await playbackController.selectTrack(index);

                        const track = playbackController.queue.getCurrentTrack();

                        if (track) {
                            mergeSettings({
                                currentTrackUri: track.uri,
                                positionSeconds: 0,
                            });
                        }
                    }}
                />
            </div>
        </main>
    );
}

export default App;
