import { Gesture } from "react-native-gesture-handler";

/**
 * Records the gestures components build (they have no test ids), so a test
 * can fire events at them with `fireGestureHandler`. Call `recordGestures()`
 * in a `beforeEach`.
 *
 * Components build new gesture objects on every render, but a mounted
 * GestureDetector keeps the ones it attached first (they have a handler tag)
 * and gives them each render's callbacks; later objects never get events.
 * So these return attached gestures only, in the order they were built.
 */
type Kind = "Pan" | "Tap" | "LongPress";

const built: { kind: Kind; gesture: { handlerTag: number } }[] = [];

export const gestures = {
    /** Attached gestures of `kind`, oldest first. */
    all(kind: Kind): never[] {
        return built.filter(b => b.kind === kind && b.gesture.handlerTag >= 0).map(b => b.gesture) as never[];
    },
    /** The newest attached gesture of `kind`. */
    latest(kind: Kind): never {
        const list = gestures.all(kind);
        if (list.length === 0) throw new Error(`No ${kind} gesture is attached`);
        return list[list.length - 1];
    },
    clear(): void {
        built.length = 0;
    },
};

export function recordGestures(): void {
    gestures.clear();
    for (const kind of ["Pan", "Tap", "LongPress"] as const) {
        const original = Gesture[kind].bind(Gesture) as () => { handlerTag: number };
        jest.spyOn(Gesture, kind).mockImplementation((() => {
            const gesture = original();
            built.push({ kind, gesture });
            return gesture;
        }) as never);
    }
}
