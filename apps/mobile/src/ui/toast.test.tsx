import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { updateSettings } from "../settings";
import { Button } from "./Button";
import { Toast } from "./Toast";
import { notify, previewToast, useToast } from "./toast-store";

beforeEach(() => {
    jest.useFakeTimers();
    updateSettings({ toasts: true, toastPosition: "top" });
    useToast.setState({ message: null, id: 0 });
});
afterEach(() => jest.useRealTimers());

describe("Button", () => {
    it("presses, and shows a spinner instead of its title while busy", async () => {
        const onPress = jest.fn();
        const { rerender } = await render(<Button title="Save" onPress={onPress} />);
        await fireEvent.press(screen.getByText("Save"));
        expect(onPress).toHaveBeenCalledTimes(1);
        await rerender(<Button title="Save" onPress={onPress} busy kind="danger" />);
        expect(screen.queryByText("Save")).toBeNull();
    });

    it("ignores presses while disabled", async () => {
        const onPress = jest.fn();
        await render(<Button title="Go" onPress={onPress} disabled kind="secondary" />);
        await fireEvent.press(screen.getByText("Go"));
        expect(onPress).not.toHaveBeenCalled();
    });
});

describe("Toast", () => {
    it("shows a message for a while, at the top by default", async () => {
        await render(<Toast />);
        await act(() => notify("Added"));
        expect(screen.getByText("Added")).toBeOnTheScreen();
        await act(() => notify("Again"));
        expect(screen.getByText("Again")).toBeOnTheScreen();
        await act(() => jest.advanceTimersByTime(3499));
        expect(screen.getByText("Again")).toBeOnTheScreen();
        await act(() => jest.advanceTimersByTime(1));
        expect(screen.queryByText("Again")).toBeNull();
    });

    it("stays quiet with messages off, except for the preview", async () => {
        updateSettings({ toasts: false, toastPosition: "bottom" });
        await render(<Toast />);
        await act(() => notify("Hidden"));
        expect(screen.queryByText("Hidden")).toBeNull();
        await act(() => previewToast());
        expect(screen.getByText("This is how messages look")).toBeOnTheScreen();
    });
});
