import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

import { type AudioEffectsSettings, loadSettings, mergeSettings } from "../settings";

/** Settings > Equalizer, as saved and as sent to the player. */
export const useAudioEffectsStore = create<{ audioEffects: AudioEffectsSettings }>(() => ({
    audioEffects: loadSettings().audioEffects,
}));

/** How often a dragged slider updates the sound. */
const SEND_INTERVAL_MS = 30;

let lastSent = 0;
let pending: ReturnType<typeof setTimeout> | null = null;

function send(): void {
    lastSent = Date.now();
    pending = null;
    const settings = useAudioEffectsStore.getState().audioEffects;
    void invoke("set_audio_effects", { settings }).catch(error =>
        console.error(`Failed to apply equalizer settings: ${error}`),
    );
}

/** Sends the current settings to the player, at most every SEND_INTERVAL_MS (always the latest). */
function sendThrottled(): void {
    if (pending !== null) return;
    const wait = SEND_INTERVAL_MS - (Date.now() - lastSent);
    if (wait <= 0) send();
    else pending = setTimeout(send, wait);
}

export function setAudioEffects(partial: Partial<AudioEffectsSettings>): void {
    const audioEffects = { ...useAudioEffectsStore.getState().audioEffects, ...partial };

    useAudioEffectsStore.setState({ audioEffects });
    mergeSettings({ audioEffects });
    sendThrottled();
}

/** At startup: the player starts flat until told otherwise. */
export function applyAudioEffects(): Promise<void> {
    return invoke("set_audio_effects", { settings: useAudioEffectsStore.getState().audioEffects });
}
