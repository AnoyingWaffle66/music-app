import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { StyleSheet } from "react-native";
import { GestureHandlerRootView, State } from "react-native-gesture-handler";
import { fireGestureHandler } from "react-native-gesture-handler/jest-utils";
import { gestures, recordGestures } from "../../test/gestures";
import { Slider } from "./Slider";

beforeEach(() => recordGestures());
afterEach(() => jest.restoreAllMocks());

const layout = (width: number) => ({ nativeEvent: { layout: { width, height: 32, x: 0, y: 0 } } });
type Props = Parameters<typeof Slider>[0];

/** A 218-wide slider from -10 to 10: the knob travels 200 points, from x = 9 to 209. */
async function slider(props: Partial<Props> = {}) {
    const onChange = jest.fn();
    const all: Props = { value: 0, min: -10, max: 10, step: 0.5, label: "Bass", onChange, ...props };
    const ui = (p: Props) => (
        <GestureHandlerRootView>
            <Slider {...p} />
        </GestureHandlerRootView>
    );
    const view = await render(ui(all));
    await fireEvent(screen.getByLabelText("Bass"), "layout", layout(218));
    return { onChange, rerender: (change: Partial<Props>) => view.rerender(ui({ ...all, ...change })) };
}

// Each render builds a pan, a tap and a double tap, in that order.
const pan = () => gestures.latest("Pan");
const tap = () => gestures.all("Tap").slice(-2)[0];
const doubleTap = () => gestures.latest("Tap");
const tapAt = (x: number) => act(async () => fireGestureHandler(tap(), [{ state: State.BEGAN, x }, { state: State.ACTIVE, x }, { state: State.END, x }]));
const drag = (...xs: number[]) =>
    act(async () => fireGestureHandler(pan(), [{ state: State.BEGAN, x: xs[0] }, ...xs.map(x => ({ state: State.ACTIVE, x })), { state: State.END, x: xs.at(-1) }]));
type Styled = { props: { style?: unknown } };
const parts = () => screen.getByLabelText("Bass").children as unknown as Styled[];
const style = (element: Styled) => StyleSheet.flatten(element.props.style as never) as Record<string, number>;

it("sets the value where it's tapped, in steps", async () => {
    const { onChange } = await slider();
    await tapAt(59);
    expect(onChange).toHaveBeenLastCalledWith(-5);
    await tapAt(112);
    // 10.3 → the nearest step.
    expect(onChange).toHaveBeenLastCalledWith(0.5);
});

it("keeps within its range past either end", async () => {
    const { onChange } = await slider();
    await tapAt(-40);
    expect(onChange).toHaveBeenLastCalledWith(-10);
    await tapAt(400);
    expect(onChange).toHaveBeenLastCalledWith(10);
});

it("follows a drag, reporting only changes", async () => {
    const { onChange } = await slider({ value: 0 });
    await drag(109, 110, 149, 209);
    // x = 109 and 110 are both 0 (the value already): no change reported.
    expect(onChange.mock.calls.map(([v]) => v)).toEqual([4, 10]);
});

it("doesn't drift with fractional steps", async () => {
    const { onChange } = await slider({ min: 0, max: 1, step: 0.1, value: 0 });
    await tapAt(69);
    expect(onChange).toHaveBeenLastCalledWith(0.3);
});

it("goes back to its reset value on a double tap", async () => {
    const { onChange, rerender } = await slider({ value: 4, resetTo: 0 });
    await act(async () => fireGestureHandler(doubleTap(), [{ state: State.BEGAN }, { state: State.ACTIVE }, { state: State.END }]));
    expect(onChange).toHaveBeenCalledWith(0);
    onChange.mockClear();
    // Already there: nothing to do.
    await rerender({ value: 0, resetTo: 0 });
    await act(async () => fireGestureHandler(doubleTap(), [{ state: State.BEGAN }, { state: State.ACTIVE }, { state: State.END }]));
    expect(onChange).not.toHaveBeenCalled();
});

it("can't be double-tapped without a reset value", async () => {
    await slider({ value: 4 });
    expect((doubleTap() as { config: { enabled: boolean } }).config.enabled).toBe(false);
});

it("ignores touches while disabled, and dims", async () => {
    const { onChange } = await slider({ disabled: true, resetTo: 0, value: 3 });
    await tapAt(59);
    await drag(9, 209);
    expect(onChange).not.toHaveBeenCalled();
    expect(style(screen.getByLabelText("Bass") as unknown as Styled).opacity).toBe(0.4);
});

it("fills from the neutral point to the value", async () => {
    const { rerender } = await slider({ value: 5, origin: 0 });
    const [, fill, knob] = parts();
    // 0 is at x = 109, 5 at x = 159.
    expect(style(fill)).toMatchObject({ left: 109, width: 50 });
    expect(style(knob).left).toBe(150);
    await rerender({ value: -5, origin: 0 });
    const [, fillLeft] = parts();
    expect(style(fillLeft)).toMatchObject({ left: 59, width: 50 });
});

it("fills from its start by default", async () => {
    await slider({ value: 0 });
    const [, fill] = parts();
    expect(style(fill)).toMatchObject({ left: 9, width: 100 });
});

it("survives a zero-width layout", async () => {
    const { onChange } = await slider();
    await fireEvent(screen.getByLabelText("Bass"), "layout", layout(0));
    await tapAt(50);
    expect(onChange).toHaveBeenLastCalledWith(10);
});

it("steps with accessibility actions, within its range", async () => {
    const { onChange, rerender } = await slider({ value: 9.8, step: 0.5 });
    const element = screen.getByLabelText("Bass");
    expect(element.props.accessibilityValue).toEqual({ min: -10, max: 10, now: 9.8 });
    await fireEvent(element, "accessibilityAction", { nativeEvent: { actionName: "increment" } });
    expect(onChange).toHaveBeenLastCalledWith(10);
    await rerender({ value: -9.9 });
    await fireEvent(screen.getByLabelText("Bass"), "accessibilityAction", { nativeEvent: { actionName: "decrement" } });
    expect(onChange).toHaveBeenLastCalledWith(-10);
    await rerender({ value: 0.1, step: 0.1 });
    await fireEvent(screen.getByLabelText("Bass"), "accessibilityAction", { nativeEvent: { actionName: "increment" } });
    expect(onChange).toHaveBeenLastCalledWith(0.2);
});
