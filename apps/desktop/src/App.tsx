import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import "./App.css";

function App() {
    const [filePath, setFilePath] = useState("");
    const [status, setStatus] = useState("Ready");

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

                <p className="status">
                    Status: {status}
                </p>
            </div>
        </main>
    );
}

export default App;