import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { configureSync } from "@music/sync";
import { loadSettings, mergeSettings } from "../settings";
import * as tauri from "./tauri";

// Settings are cached in memory; each test starts from the defaults.
const defaultSettings = loadSettings();

// jsdom has no ResizeObserver; components only need it not to crash.
globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
};

let uuid = 0;
configureSync({ storage: localStorage, uuid: () => `uuid-${++uuid}` });

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke, convertFileSrc: tauri.convertFileSrc }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => tauri.currentWindow }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: tauri.dialogOpen }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: tauri.openUrl }));

afterEach(() => {
    cleanup();
    tauri.resetTauri();
    mergeSettings(defaultSettings);
    localStorage.clear();
    vi.useRealTimers();
});
