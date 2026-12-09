import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { scheduleOnRN } from "react-native-worklets";
import { colors } from "./theme";

const KNOB = 18;

interface SliderProps {
    value: number;
    min: number;
    max: number;
    step: number;
    /** Where the filled part starts: `min` unless the middle is the neutral point. */
    origin?: number;
    /** A double tap puts it back here. */
    resetTo?: number;
    disabled?: boolean;
    label: string;
    onChange: (value: number) => void;
}

/**
 * Drag (or tap) along it to set a value. A drag must go sideways to start,
 * so scrolling past it in a list doesn't change it.
 */
export function Slider({ value, min, max, step, origin = min, resetTo, disabled, label, onChange }: SliderProps) {
    const [width, setWidth] = useState(1);
    const span = max - min;
    const at = (x: number) => {
        const raw = min + Math.min(1, Math.max(0, (x - KNOB / 2) / Math.max(1, width - KNOB))) * span;
        const stepped = Math.round(raw / step) * step;
        // Rounded so 0.1 + 0.2 steps don't drift.
        return Math.min(max, Math.max(min, Math.round(stepped * 1000) / 1000));
    };
    const set = (x: number) => {
        const next = at(x);
        if (next !== value) onChange(next);
    };
    const reset = () => {
        if (resetTo !== undefined && resetTo !== value) onChange(resetTo);
    };

    const pan = Gesture.Pan()
        .enabled(!disabled)
        .activeOffsetX([-6, 6])
        .failOffsetY([-12, 12])
        .onUpdate(event => scheduleOnRN(set, event.x));
    const tap = Gesture.Tap()
        .enabled(!disabled)
        .onEnd(event => scheduleOnRN(set, event.x));
    const doubleTap = Gesture.Tap()
        .enabled(!disabled && resetTo !== undefined)
        .numberOfTaps(2)
        .onEnd(() => scheduleOnRN(reset));

    const track = Math.max(1, width - KNOB);
    const position = (v: number) => ((v - min) / span) * track + KNOB / 2;
    const from = position(Math.min(origin, value));
    const to = position(Math.max(origin, value));

    return (
        <GestureDetector gesture={Gesture.Race(pan, Gesture.Exclusive(doubleTap, tap))}>
            <View
                style={[styles.hit, disabled && styles.disabled]}
                onLayout={event => setWidth(Math.max(1, event.nativeEvent.layout.width))}
                accessible
                accessibilityRole="adjustable"
                accessibilityLabel={label}
                accessibilityValue={{ min, max, now: value }}
                accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
                onAccessibilityAction={event => {
                    const delta = event.nativeEvent.actionName === "increment" ? step : -step;
                    onChange(Math.min(max, Math.max(min, Math.round((value + delta) * 1000) / 1000)));
                }}
            >
                <View style={styles.rail} />
                <View style={[styles.fill, { left: from, width: Math.max(0, to - from) }]} />
                <View style={[styles.knob, { left: position(value) - KNOB / 2 }]} />
            </View>
        </GestureDetector>
    );
}

const styles = StyleSheet.create({
    hit: { height: 32, justifyContent: "center" },
    disabled: { opacity: 0.4 },
    rail: {
        position: "absolute",
        left: KNOB / 2,
        right: KNOB / 2,
        height: 4,
        borderRadius: 2,
        backgroundColor: colors.border,
    },
    fill: { position: "absolute", height: 4, borderRadius: 2, backgroundColor: colors.accentFill },
    knob: {
        position: "absolute",
        width: KNOB,
        height: KNOB,
        borderRadius: KNOB / 2,
        backgroundColor: colors.text,
    },
});
