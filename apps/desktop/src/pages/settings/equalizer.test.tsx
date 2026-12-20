import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AUDIO_EFFECTS, EQ_PRESETS, loadSettings } from "../../settings";
import { applyAudioEffects, setAudioEffects, useAudioEffectsStore } from "../../stores/audio-effects-store";
import { resetStore } from "../../test/fixtures";
import { invokeCalls, onInvoke } from "../../test/tauri";
import { EqualizerSection } from "./EqualizerSection";

// The store throttles with module state; each test starts well after the last send.
let now = Date.UTC(2030, 0, 1);

beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime((now += 60_000));
    resetStore(useAudioEffectsStore);
    useAudioEffectsStore.setState({ audioEffects: { ...DEFAULT_AUDIO_EFFECTS, bands: [...DEFAULT_AUDIO_EFFECTS.bands] } });
    onInvoke("set_audio_effects", null);
    onInvoke("loudness_backlog", 0);
});

// No send left pending for the next test.
afterEach(() => vi.runOnlyPendingTimers());

const effects = () => useAudioEffectsStore.getState().audioEffects;
const sent = () => invokeCalls("set_audio_effects").map(args => args?.settings);

describe("audio effects store", () => {
    it("applies a change at once, saves it and sends it to the player", () => {
        setAudioEffects({ preampDb: 3 });
        expect(effects().preampDb).toBe(3);
        expect(loadSettings().audioEffects.preampDb).toBe(3);
        expect(sent()).toEqual([{ ...DEFAULT_AUDIO_EFFECTS, preampDb: 3 }]);
    });

    it("sends a dragged slider at most every 30 ms, always the latest value", () => {
        setAudioEffects({ balance: 0.1 });
        setAudioEffects({ balance: 0.2 });
        setAudioEffects({ balance: 0.3 });
        expect(sent().map(s => (s as { balance: number }).balance)).toEqual([0.1]);
        vi.advanceTimersByTime(29);
        expect(sent()).toHaveLength(1);
        vi.advanceTimersByTime(1);
        expect(sent().map(s => (s as { balance: number }).balance)).toEqual([0.1, 0.3]);
        // Long after: straight away again.
        vi.advanceTimersByTime(1000);
        setAudioEffects({ balance: 0.4 });
        expect(sent()).toHaveLength(3);
    });

    it("logs when the player refuses the settings", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        onInvoke("set_audio_effects", () => Promise.reject("no device"));
        setAudioEffects({ width: 1.5 });
        await vi.waitFor(() => expect(error).toHaveBeenCalledWith("Failed to apply equalizer settings: no device"));
        error.mockRestore();
    });

    it("sends the saved settings at startup", async () => {
        useAudioEffectsStore.setState({ audioEffects: { ...DEFAULT_AUDIO_EFFECTS, bassDb: 4 } });
        await applyAudioEffects();
        expect(sent()).toEqual([{ ...DEFAULT_AUDIO_EFFECTS, bassDb: 4 }]);
    });
});

describe("EqualizerSection", () => {
    const press = (name: string, key: "ArrowRight" | "ArrowLeft") =>
        fireEvent.keyDown(screen.getByRole("slider", { name }), { key, keyCode: key === "ArrowRight" ? 39 : 37 });
    const sliderBox = (name: string) => screen.getByRole("slider", { name }).closest(".settings-viz__slider, .settings-eq__band")!;
    const preset = () => screen.getByRole("combobox", { name: "Preset" }) as HTMLSelectElement;

    it("shows the settings, flat to begin with", () => {
        render(<EqualizerSection />);
        expect(screen.getByRole("heading", { name: "Equalizer" })).toBeInTheDocument();
        expect(screen.getByRole("checkbox", { name: "Apply the equalizer" })).toBeChecked();
        expect(screen.getByRole("checkbox", { name: "Play every song at the same loudness" })).not.toBeChecked();
        expect(preset().value).toBe("Flat");
        expect(within(preset()).queryByRole("option", { name: "Custom" })).toBeNull();
        expect(screen.getByText("100%")).toBeInTheDocument();
        expect(screen.getAllByRole("slider")).toHaveLength(15);
        expect(screen.getByRole("slider", { name: "1kHz" })).toHaveAttribute("aria-valuenow", "0");
    });

    it("turns the gain sliders, showing their value", () => {
        render(<EqualizerSection />);
        press("Preamp", "ArrowRight");
        press("Bass", "ArrowLeft");
        press("Treble", "ArrowRight");
        expect(effects()).toMatchObject({ preampDb: 0.5, bassDb: -0.5, trebleDb: 0.5 });
        expect(screen.getAllByText("+0.5 dB")).toHaveLength(2);
        expect(screen.getByText("−0.5 dB")).toBeInTheDocument();
    });

    it("puts a slider back to the middle on double-click", () => {
        useAudioEffectsStore.setState({ audioEffects: { ...effects(), preampDb: 6, bassDb: 2, trebleDb: -3, balance: 0.5, width: 1.6 } });
        render(<EqualizerSection />);
        for (const name of ["Preamp", "Bass", "Treble", "Balance", "Stereo width"]) fireEvent.doubleClick(sliderBox(name));
        expect(effects()).toMatchObject({ preampDb: 0, bassDb: 0, trebleDb: 0, balance: 0, width: 1 });
    });

    it("moves EQ bands, calling the result Custom, and resets a band on double-click", () => {
        render(<EqualizerSection />);
        press("1kHz", "ArrowLeft");
        press("31Hz", "ArrowRight");
        expect(effects().bands).toEqual([0.5, 0, 0, 0, 0, -0.5, 0, 0, 0, 0]);
        expect(preset().value).toBe("custom");
        expect(within(preset()).getByRole("option", { name: "Custom" })).toBeInTheDocument();
        expect(screen.getByText("−0.5")).toBeInTheDocument();
        fireEvent.doubleClick(sliderBox("1kHz"));
        expect(effects().bands[5]).toBe(0);
    });

    it("picks a preset", async () => {
        render(<EqualizerSection />);
        await userEvent.selectOptions(preset(), "Rock");
        const rock = EQ_PRESETS.find(p => p.name === "Rock")!;
        expect(effects().bands).toEqual(rock.bands);
        expect(effects().bands).not.toBe(rock.bands);
        expect(preset().value).toBe("Rock");
    });

    it("moves balance and width", () => {
        render(<EqualizerSection />);
        press("Balance", "ArrowRight");
        press("Stereo width", "ArrowLeft");
        expect(effects().balance).toBeCloseTo(0.05);
        expect(effects().width).toBeCloseTo(0.95);
        expect(screen.getByText("95%")).toBeInTheDocument();
    });

    it("locks the equalizer while it's off", async () => {
        useAudioEffectsStore.setState({ audioEffects: { ...effects(), preampDb: 6, bands: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] } });
        render(<EqualizerSection />);
        await userEvent.click(screen.getByRole("checkbox", { name: "Apply the equalizer" }));
        expect(effects().enabled).toBe(false);
        expect(preset()).toBeDisabled();
        expect(document.querySelector(".settings-eq__controls")).toHaveClass("settings-viz--disabled");
        for (const name of ["Preamp", "Balance", "Stereo width", "31Hz"]) fireEvent.doubleClick(sliderBox(name));
        expect(effects()).toMatchObject({ preampDb: 6, bands: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
    });

    it("resets everything but normalization", async () => {
        useAudioEffectsStore.setState({
            audioEffects: { ...effects(), enabled: false, preampDb: 6, balance: -1, bands: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], normalize: true, targetLufs: -11 },
        });
        render(<EqualizerSection />);
        await userEvent.click(screen.getByRole("button", { name: "Reset" }));
        expect(effects()).toEqual({ ...DEFAULT_AUDIO_EFFECTS, normalize: true, targetLufs: -11 });
    });

    it("turns on normalization and picks its loudness", async () => {
        render(<EqualizerSection />);
        const loud = screen.getByRole("radio", { name: "Loud" });
        expect(loud).toBeDisabled();
        expect(screen.getByRole("radio", { name: "Normal" })).toHaveAttribute("aria-checked", "true");
        await userEvent.click(screen.getByRole("checkbox", { name: "Play every song at the same loudness" }));
        expect(effects().normalize).toBe(true);
        await userEvent.click(loud);
        expect(effects().targetLufs).toBe(-11);
    });

    it("shows how many songs are left to measure while normalizing, polling every 2 s", async () => {
        let left = 1234;
        onInvoke("loudness_backlog", () => left);
        useAudioEffectsStore.setState({ audioEffects: { ...effects(), normalize: true } });
        render(<EqualizerSection />);
        expect(await screen.findByText("Measuring your library: 1,234 songs left")).toBeInTheDocument();
        left = 1;
        await act(() => vi.advanceTimersByTimeAsync(2000));
        expect(screen.getByText("Measuring your library: 1 song left")).toBeInTheDocument();
        left = 0;
        await act(() => vi.advanceTimersByTimeAsync(2000));
        expect(screen.queryByText(/Measuring your library/)).toBeNull();
        expect(invokeCalls("loudness_backlog")).toHaveLength(3);
    });

    it("stops polling when normalization goes off, and ignores a failed poll", async () => {
        onInvoke("loudness_backlog", () => Promise.reject("busy"));
        useAudioEffectsStore.setState({ audioEffects: { ...effects(), normalize: true } });
        render(<EqualizerSection />);
        await act(() => vi.advanceTimersByTimeAsync(2000));
        expect(invokeCalls("loudness_backlog")).toHaveLength(2);
        onInvoke("loudness_backlog", 50);
        await act(() => vi.advanceTimersByTimeAsync(2000));
        expect(screen.getByText("Measuring your library: 50 songs left")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("checkbox", { name: "Play every song at the same loudness" }));
        expect(screen.queryByText(/Measuring your library/)).toBeNull();
        await act(() => vi.advanceTimersByTimeAsync(10_000));
        expect(invokeCalls("loudness_backlog")).toHaveLength(3);
    });
});
