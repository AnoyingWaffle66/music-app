import { useEffect, useState } from "react";
import Slider from "rc-slider";
import { invoke } from "@tauri-apps/api/core";
import "./App.css";
import "rc-slider/assets/index.css";

function App() {
    const [filePath, setFilePath] = useState("");
    const [status, setStatus] = useState("Ready");
    const [volumeValue, setVolumeValue] = useState(1.0);

    async function playFile() {
        try {
            await invoke("play_file", {
                path: filePath
            });

            setStatus("Playing");
        } catch (error) {
            setStatus(`Error: ${String(error)}`);
        }
    }

    async function pauseFile() {
        try {
            await invoke("pause_file");

            setStatus("Paused");
        } catch (error) {
            setStatus(`Error: ${String(error)}`);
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
                    <button
                        onClick={playFile}
                        disabled={!filePath.trim()}
                    >
                        Play
                    </button>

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