import type { ReactNode } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
    Extrapolation,
    interpolate,
    interpolateColor,
    useAnimatedStyle,
    useSharedValue,
    withSpring,
    withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { colors } from "../theme";

/** How far a row must travel before letting go does something. */
const THRESHOLD = 96;
const SPRING = { damping: 22, stiffness: 260, mass: 0.6 };

interface Props {
    children: ReactNode;
    height: number;
    /** Swipe right: add to the queue. */
    onQueue: () => void;
    /** Swipe left: remove (only where something can be removed). */
    onRemove?: () => void;
}

function tick() {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

/**
 * A row that follows the finger sideways. Right past the threshold adds the
 * song to the queue and springs back; left (when `onRemove` is given)
 * slides the row away, folds it up and removes it. Vertical moves are left
 * to the list's scrolling.
 */
export function SwipeRow({ children, height, onQueue, onRemove }: Props) {
    const { width } = useWindowDimensions();
    const x = useSharedValue(0);
    const rowHeight = useSharedValue(height);
    /** 1: letting go queues; -1: letting go removes; 0: nothing. */
    const armed = useSharedValue(0);
    const canRemove = onRemove !== undefined;

    const queue = () => onQueue();
    const remove = () => {
        onRemove?.();
        // If the row is still shown (the removal didn't happen), bring it back.
        setTimeout(() => {
            rowHeight.set(height);
            x.set(0);
        }, 80);
    };

    const pan = Gesture.Pan()
        .activeOffsetX([-14, 14])
        .failOffsetY([-12, 12])
        .onUpdate(event => {
            let travel = event.translationX;
            // Nothing to the left here: give a little, then stop.
            if (travel < 0 && !canRemove) travel = Math.max(travel * 0.15, -14);
            x.set(travel);

            const now = travel >= THRESHOLD ? 1 : canRemove && travel <= -THRESHOLD ? -1 : 0;
            if (now !== armed.value) {
                armed.set(now);
                if (now !== 0) scheduleOnRN(tick);
            }
        })
        .onEnd(() => {
            if (armed.value === 1) {
                scheduleOnRN(queue);
                x.set(withSpring(0, SPRING));
            } else if (armed.value === -1) {
                x.set(
                    withTiming(-width, { duration: 180 }, finished => {
                        if (!finished) return;
                        rowHeight.set(
                            withTiming(0, { duration: 160 }, done => {
                                if (done) scheduleOnRN(remove);
                            }),
                        );
                    }),
                );
            } else {
                x.set(withSpring(0, SPRING));
            }
        })
        .onFinalize(() => {
            if (armed.value !== -1 && x.value !== 0 && Math.abs(x.value) < width) x.set(withSpring(0, SPRING));
            armed.set(0);
        });

    const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
    const wrapStyle = useAnimatedStyle(() => ({ height: rowHeight.value }));

    const queueStripStyle = useAnimatedStyle(() => ({
        opacity: interpolate(x.value, [0, 24], [0, 1], Extrapolation.CLAMP),
        backgroundColor: interpolateColor(x.value, [THRESHOLD - 1, THRESHOLD], [colors.raised, colors.accentFill]),
    }));
    const queueIconStyle = useAnimatedStyle(() => ({
        transform: [{ scale: withSpring(armed.value === 1 ? 1.25 : 1, SPRING) }],
    }));
    const removeStripStyle = useAnimatedStyle(() => ({
        opacity: interpolate(-x.value, [0, 24], [0, 1], Extrapolation.CLAMP),
        backgroundColor: interpolateColor(-x.value, [THRESHOLD - 1, THRESHOLD], [colors.raised, colors.danger]),
    }));
    const removeIconStyle = useAnimatedStyle(() => ({
        transform: [{ scale: withSpring(armed.value === -1 ? 1.25 : 1, SPRING) }],
    }));

    return (
        <Animated.View style={[styles.wrap, wrapStyle]}>
            <Animated.View style={[StyleSheet.absoluteFill, styles.queueStrip, queueStripStyle]}>
                <Animated.View style={queueIconStyle}>
                    <MaterialIcons name="playlist-add" size={26} color={colors.text} />
                </Animated.View>
            </Animated.View>
            {canRemove && (
                <Animated.View style={[StyleSheet.absoluteFill, styles.removeStrip, removeStripStyle]}>
                    <Animated.View style={removeIconStyle}>
                        <MaterialIcons name="remove-circle-outline" size={26} color={colors.text} />
                    </Animated.View>
                </Animated.View>
            )}
            <GestureDetector gesture={pan}>
                <Animated.View style={[styles.row, rowStyle]}>
                    <View style={{ height }}>{children}</View>
                </Animated.View>
            </GestureDetector>
        </Animated.View>
    );
}

const styles = StyleSheet.create({
    wrap: { overflow: "hidden" },
    row: { backgroundColor: colors.background },
    queueStrip: { alignItems: "flex-start", justifyContent: "center", paddingLeft: 28 },
    removeStrip: { alignItems: "flex-end", justifyContent: "center", paddingRight: 28 },
});
