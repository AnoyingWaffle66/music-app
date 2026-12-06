import { PlaybackControllerDesktop } from "../playback-controller";
import { onInvoke } from "./tauri";

/** A real playback controller over a fake audio backend. */
export function testController(): PlaybackControllerDesktop {
    const status = { position: 0, finished: false };
    onInvoke("play_file", 180);
    onInvoke("load_file", 150);
    onInvoke("pause_file", null);
    onInvoke("resume_file", null);
    onInvoke("seek_file", null);
    onInvoke("set_volume", null);
    onInvoke("release_file", null);
    onInvoke("get_playback_status", () => status);
    return new PlaybackControllerDesktop();
}
