import { useState } from "react";
import { StyleSheet, Text, View, type GestureResponderEvent } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { player } from "../playback/controller";
import { formatTime } from "./format";
import { ProgressFill, usePlayerTiming, useProgress } from "./PlayerProgress";
import { colors } from "./theme";

/** The playing song's position; drag or tap to seek. */
export function SeekBar() {
    const timing = usePlayerTiming();
    const { position, duration } = timing;
    const [width, setWidth] = useState(1);
    const [dragging, setDragging] = useState<number | null>(null);
    const progress = useProgress(timing, dragging);

    const fraction = (event: GestureResponderEvent) => Math.min(1, Math.max(0, event.nativeEvent.locationX / width));

    const knobStyle = useAnimatedStyle(() => ({
        transform: [{ translateX: progress.get() * width }],
    }));

    return (
        <View>
            <View
                style={styles.hit}
                onLayout={event => setWidth(Math.max(1, event.nativeEvent.layout.width))}
                onStartShouldSetResponder={() => true}
                onMoveShouldSetResponder={() => true}
                onResponderTerminationRequest={() => false}
                onResponderGrant={event => setDragging(fraction(event))}
                onResponderMove={event => setDragging(fraction(event))}
                onResponderRelease={event => {
                    const f = fraction(event);
                    setDragging(null);
                    if (duration > 0) void player.seek(f * duration);
                }}
                onResponderTerminate={() => setDragging(null)}
            >
                <View style={styles.track} pointerEvents="none">
                    <ProgressFill progress={progress} width={width} height={4} />
                </View>
                <Animated.View pointerEvents="none" style={[styles.knob, knobStyle]} />
            </View>
            <View style={styles.times}>
                <Text style={styles.time}>{formatTime(dragging !== null ? dragging * duration : position)}</Text>
                <Text style={styles.time}>{formatTime(duration)}</Text>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    hit: { height: 28, justifyContent: "center" },
    track: {
        height: 4,
        borderRadius: 2,
        backgroundColor: colors.border,
        overflow: "hidden",
    },
    knob: {
        position: "absolute",
        left: 0,
        width: 14,
        height: 14,
        borderRadius: 7,
        marginLeft: -7,
        backgroundColor: colors.text,
    },
    times: { flexDirection: "row", justifyContent: "space-between" },
    time: { color: colors.muted, fontSize: 12, fontVariant: ["tabular-nums"] },
});
