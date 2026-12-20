const mockBacklog = { value: 0, calls: [] as boolean[] };
jest.mock("../playback/equalizer", () => ({
    // The real one sends to the player too (playback/equalizer.test.ts); here the setting is enough.
    setAudioEffects: (change: object) => {
        const { useSettings } = require("../settings");
        useSettings.setState({ audioEffects: { ...useSettings.getState().audioEffects, ...change } });
    },
    useLoudnessBacklog: (normalize: boolean) => {
        mockBacklog.calls.push(normalize);
        return normalize ? mockBacklog.value : 0;
    },
}));

import { DEFAULT_AUDIO_EFFECTS, EQ_PRESETS, type AudioEffectsSettings } from "@music/shared-types";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { byProps } from "../../test/queries";
import { settings, useSettings } from "../settings";
import { Dropdown } from "./Dropdown";
import { EqualizerSettings } from "./EqualizerSettings";

const effects = () => settings().audioEffects;
const setEffects = (change: Partial<AudioEffectsSettings>) =>
    useSettings.setState({ audioEffects: { ...DEFAULT_AUDIO_EFFECTS, bands: [...DEFAULT_AUDIO_EFFECTS.bands], ...change } });

beforeEach(() => {
    mockBacklog.value = 0;
    mockBacklog.calls = [];
    setEffects({});
});

describe("Dropdown", () => {
    const options = [
        { value: "a", label: "Apple" },
        { value: "b", label: "Banana" },
    ] as const;

    it("shows the choice, and lists the choices to pick from when pressed", async () => {
        const onChange = jest.fn();
        await render(<Dropdown label="Fruit" shown="Apple" options={options} value="a" onChange={onChange} />);
        expect(screen.queryByText("Banana")).toBeNull();
        await fireEvent.press(screen.getByRole("button", { name: "Fruit: Apple" }));
        expect(screen.getByText("Fruit")).toBeOnTheScreen();
        await fireEvent.press(screen.getByText("Banana"));
        expect(onChange).toHaveBeenCalledWith("b");
        expect(screen.queryByText("Banana")).toBeNull();
    });

    it("closes without picking when the backdrop is pressed or back is pressed", async () => {
        const onChange = jest.fn();
        await render(<Dropdown label="Fruit" shown="Custom" options={options} value={null} onChange={onChange} />);
        await fireEvent.press(screen.getByRole("button", { name: "Fruit: Custom" }));
        await fireEvent.press(screen.getByText("Fruit"));
        expect(screen.queryByText("Banana")).toBeNull();
        await fireEvent.press(screen.getByRole("button", { name: "Fruit: Custom" }));
        await act(async () => byProps({ onRequestClose: Function }).props.onRequestClose());
        expect(screen.queryByText("Banana")).toBeNull();
        expect(onChange).not.toHaveBeenCalled();
    });

    it("doesn't open while disabled", async () => {
        await render(<Dropdown label="Fruit" shown="Apple" options={options} value="a" disabled onChange={jest.fn()} />);
        await fireEvent.press(screen.getByRole("button", { name: "Fruit: Apple" }));
        expect(screen.queryByText("Banana")).toBeNull();
    });
});

describe("EqualizerSettings", () => {
    const show = () =>
        render(
            <GestureHandlerRootView>
                <EqualizerSettings />
            </GestureHandlerRootView>,
        );
    const [normalizeSwitch, applySwitch] = [0, 1].map(i => () => screen.getAllByRole("switch")[i]);
    const step = (label: string, actionName: "increment" | "decrement") =>
        fireEvent(screen.getByLabelText(label), "accessibilityAction", { nativeEvent: { actionName } });

    it("shows the settings, flat to begin with", async () => {
        await show();
        expect(normalizeSwitch().props.value).toBe(false);
        expect(applySwitch().props.value).toBe(true);
        expect(screen.getByRole("button", { name: "Preset: Flat" })).toBeOnTheScreen();
        expect(screen.getAllByText("0 dB")).toHaveLength(3);
        expect(screen.getByText("Center")).toBeOnTheScreen();
        expect(screen.getByText("100%")).toBeOnTheScreen();
    });

    it("turns normalization on and picks how loud", async () => {
        await show();
        await fireEvent.press(screen.getByText("Loud"));
        expect(effects().targetLufs).toBe(-14);
        await fireEvent(normalizeSwitch(), "valueChange", true);
        expect(effects().normalize).toBe(true);
        await fireEvent.press(screen.getByText("Loud"));
        expect(effects().targetLufs).toBe(-11);
    });

    it("says how many songs are left to measure", async () => {
        mockBacklog.value = 1234;
        setEffects({ normalize: true });
        await show();
        expect(screen.getByText("Measuring your library: 1,234 songs left")).toBeOnTheScreen();
        mockBacklog.value = 1;
        await act(async () => setEffects({ normalize: true, bassDb: 1 }));
        expect(screen.getByText("Measuring your library: 1 song left")).toBeOnTheScreen();
        await act(async () => setEffects({ normalize: false }));
        expect(screen.queryByText(/Measuring your library/)).toBeNull();
    });

    it("turns the gains, showing them in dB", async () => {
        await show();
        await step("Preamp", "increment");
        await step("Bass", "decrement");
        await step("Treble", "increment");
        expect(effects()).toMatchObject({ preampDb: 0.5, bassDb: -0.5, trebleDb: 0.5 });
        expect(screen.getAllByText("+0.5 dB")).toHaveLength(2);
        expect(screen.getByText("−0.5 dB")).toBeOnTheScreen();
    });

    it("words the balance and width", async () => {
        await show();
        await step("Balance", "decrement");
        expect(screen.getByText("5% left")).toBeOnTheScreen();
        await act(async () => setEffects({ balance: 0.25, width: 1.5 }));
        expect(screen.getByText("25% right")).toBeOnTheScreen();
        expect(screen.getByText("150%")).toBeOnTheScreen();
        await step("Stereo width", "decrement");
        expect(effects().width).toBe(1.45);
    });

    it("picks a preset, showing Custom for bands that match none", async () => {
        await show();
        await fireEvent.press(screen.getByRole("button", { name: "Preset: Flat" }));
        await fireEvent.press(screen.getByText("Rock"));
        const rock = EQ_PRESETS.find(p => p.name === "Rock")!;
        expect(effects().bands).toEqual(rock.bands);
        expect(effects().bands).not.toBe(rock.bands);
        await act(async () => setEffects({ bands: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }));
        expect(screen.getByRole("button", { name: "Preset: Custom" })).toBeOnTheScreen();
    });

    it("locks the equalizer while it's off", async () => {
        await show();
        await fireEvent(applySwitch(), "valueChange", false);
        expect(effects().enabled).toBe(false);
        await fireEvent.press(screen.getByRole("button", { name: "Preset: Flat" }));
        expect(screen.queryByText("Rock")).toBeNull();
    });

    it("resets everything but normalization", async () => {
        setEffects({ enabled: false, preampDb: 6, balance: -1, width: 2, bands: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], normalize: true, targetLufs: -18 });
        await show();
        await fireEvent.press(screen.getByText("Reset"));
        expect(effects()).toEqual({ ...DEFAULT_AUDIO_EFFECTS, normalize: true, targetLufs: -18 });
    });
});
