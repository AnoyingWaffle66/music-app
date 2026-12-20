import { Gesture } from "react-native-gesture-handler";

/**
 * Records the gestures components build (they have no test ids), so a test
 * can fire events at them with `fireGestureHandler`. Call `recordGestures()`
 * in a `beforeEach`. Gestures are rebuilt on every render, and only the ones
 * attached by the latest render receive events: `gestures.latest("Pan")` is
 * the newest pan gesture; `gestures.all("Tap")` every tap built since the
 * last `gestures.clear()`, oldest first.
 */
type Kind = "Pan" | "Tap" | "LongPress";

const built: { kind: Kind; gesture: unknown }[] = [];

export const gestures = {
    all(kind: Kind): never[] {
        return built.filter(b => b.kind === kind).map(b => b.gesture) as never[];
    },
    latest(kind: Kind): never {
        const list = gestures.all(kind);
        if (list.length === 0) throw new Error(`No ${kind} gesture was built`);
        return list[list.length - 1];
    },
    clear(): void {
        built.length = 0;
    },
};

export function recordGestures(): void {
    gestures.clear();
    for (const kind of ["Pan", "Tap", "LongPress"] as const) {
        const original = Gesture[kind].bind(Gesture) as () => unknown;
        jest.spyOn(Gesture, kind).mockImplementation((() => {
            const gesture = original();
            built.push({ kind, gesture });
            return gesture;
        }) as never);
    }
}
