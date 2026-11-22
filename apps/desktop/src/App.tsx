import { useEffect, useRef, useState } from "react";
import Slider from "rc-slider";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { PlaybackState } from "./enums/PlaybackState";
import { PlaybackProgress } from "@music/shared-types";
import "./App.css";
import "rc-slider/assets/index.css";
import { PlaybackButton } from "./components/playback-button/PlaybackButton";
import { Track } from "@music/shared-types";
import { PlaybackControllerDesktop } from "./playback-controller";

function App() {
    const [filePath, setFilePath] = useState("");
    const [status, setStatus] = useState("Ready");
    const [volumeValue, setVolumeValue] = useState(1.0);
    const [playbackState, setPlayBackState] = useState(PlaybackState.STOPPED);
    const [songCounter, setSongCounter] = useState(0);
    const changingPosition = useRef(false);
    const positionRequestId = useRef(0);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);
    const playbackController = new PlaybackControllerDesktop();

    async function playFile() {
        try {
            await invoke("play_file", {
                path: filePath
            });
            setSongCounter(counter => counter + 1);
            setStatus("Playing");
            setPlayBackState(PlaybackState.PLAYING);
        } catch (error) {
            console.error(String(error))
            setStatus(`Error: ${String(error)}`);
        }
    }

    async function pauseFile() {
        try {
            await invoke("pause_file");

            setStatus("Paused");
            setPlayBackState(PlaybackState.PAUSED);
        } catch (error) {
            console.error(String(error))
            setStatus(`Error: ${String(error)}`);
        }
    }

    async function resumeFile() {
        try {
            await invoke("resume_file");

            setStatus("Playing");
            setPlayBackState(PlaybackState.PLAYING)
        } catch (error) {
            console.error(String(error))
            setStatus(`Error: ${String(error)}`)
        }
    }

    async function seek(seekPos: Number) {
        await playbackController.seek(seekPos);
    }

    async function selectMusicFolder() {
        const folder = await open({
            directory: true,
            multiple: false
        });

        if (!folder) return;

        const tracks = await invoke<Track[]>(
            "scan_music_folder",
            { path: folder }
        );
        playbackController.queue.setQueue(tracks);
    }

    useEffect(() => {
        async function getDuration() {
            try {
                const currentDuration = await invoke<number>(
                    "get_duration"
                );

                setDuration(currentDuration);
            } catch (error) {
                console.error(String(error));
            }
        }
        getDuration();
    }, [songCounter])

    useEffect(() => {
        async function setVolume(volume: number) {
            try {
                await invoke("set_volume", {
                    volume: volume
                });
            } catch (error) {
                console.error(String(error));
            }
        }
        setVolume(volumeValue);
    }, [volumeValue])

    useEffect(() => {
        if (playbackState !== PlaybackState.PLAYING) return;

        let requestInProgress = false;

        const interval = setInterval(async () => {
            if (changingPosition.current || requestInProgress) return;

            requestInProgress = true;
            const requestId = positionRequestId.current;

            try {
                const currentPosition = await invoke<number>(
                    "get_position"
                );

                const finished = await invoke<boolean>("is_end");
                if (finished) {
                    await playbackController.next();
                }

                // Ignore stale responses.
                if (
                    !changingPosition.current &&
                    requestId === positionRequestId.current
                ) {
                    setPosition(currentPosition);
                }
            } catch (error) {
                console.error(String(error));
            } finally {
                requestInProgress = false;
            }
        }, 100);

        return () => clearInterval(interval);
    }, [playbackState]);

    return (
        <main className="container">
            <h1>Music Player</h1>

            <div className="player">
                <label htmlFor="file-path">
                    MP3 File Path
                </label>

                <input
                    id="file-path"
                    type="text"
                    value={filePath}
                    onChange={(e) => setFilePath(e.target.value)}
                    placeholder="Enter absolute file path..."
                    spellCheck={false}
                />

                <div className="buttons">
                    <PlaybackButton state={playbackState} onClick={() => {
                        switch(playbackState) {
                            case PlaybackState.PLAYING:
                                pauseFile();
                                break;
                            case PlaybackState.PAUSED:
                                resumeFile();
                                break;
                            case PlaybackState.STOPPED:
                                playFile();
                                break;
                        }
                    }
                    } />
                </div>

                <div>
                    Song Position
                    <Slider 
                        min={0} 
                        max={duration} 
                        step={0.1} 
                        value={position} 
                        onChange={(value) => {
                            changingPosition.current = true;
                            positionRequestId.current++;

                            setPosition(Number(value))
                        }}
                        onChangeComplete={async (value) => {
                            try {
                                await playbackController.seek(Number(value))
                                setPosition(Number(value))
                            } finally {
                                changingPosition.current = false;
                                positionRequestId.current++;
                            }
                        }}
                    />
                </div>
                <div>
                    Volume
                    <Slider 
                        min={0.0} 
                        max={1.0} 
                        step={0.01} 
                        value={volumeValue} 
                        onChange={(value) => setVolumeValue(Number(value))} 
                    />
                </div>

                <p className="status">
                    Status: {status}
                </p>
            </div>
        </main>
    );
}

export default App;