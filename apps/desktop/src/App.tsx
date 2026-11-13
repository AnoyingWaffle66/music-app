import { useEffect, useState } from "react";
import Slider from "rc-slider";
import { invoke } from "@tauri-apps/api/core";
import { PlaybackState } from "./enums/PlaybackState";
import "./App.css";
import "rc-slider/assets/index.css";
import { PlaybackButton } from "./playback-button/PlaybackButton";

function App() {
    const [filePath, setFilePath] = useState("");
    const [status, setStatus] = useState("Ready");
    const [volumeValue, setVolumeValue] = useState(1.0);
    const [playbackState, setPlayBackState] = useState(PlaybackState.STOPPED);

    async function playFile() {
        try {
            await invoke("play_file", {
                path: filePath
            });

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
                    }></PlaybackButton>

                    <button onClick={pauseFile}>
                        Pause
                    </button>
                </div>

                <div>
                    <Slider min={0.0} max={1.0} step={0.01} value={volumeValue} onChange={(value) => setVolumeValue(Number(value))}></Slider>
                </div>

                <p className="status">
                    Status: {status}
                </p>
            </div>
        </main>
    );
}

export default App;