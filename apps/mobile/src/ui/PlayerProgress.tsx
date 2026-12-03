import { useLayoutEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
    cancelAnimation,
    Easing,
    useAnimatedStyle,
    useSharedValue,
    withSequence,
    withTiming,
    type SharedValue,
} from "react-native-reanimated";
import type { PlayerSnapshot } from "../playback/controller";
import { shallowEqual, usePlayerSelector } from "../playback/use-player";
import { colors } from "./theme";

/**
 * Where the song is, for progress bars. Only these components follow the
 * player's position ticks, so the screens around them don't re-render
 * twice a second. Between ticks the bar moves on by itself (on the UI
 * thread), and each tick, seek or pause puts it back in step.
 */

export interface PlayerTiming {
    position: number;
    positionAt: number;
    duration: number;
    playing: boolean;
}

const selectTiming = (snapshot: PlayerSnapshot): PlayerTiming => ({
    position: snapshot.position,
    positionAt: snapshot.positionAt,
    duration: snapshot.duration,
    playing: snapshot.playing,
});

export function usePlayerTiming(): PlayerTiming {
    return usePlayerSelector(selectTiming, shallowEqual);
}

/** The share of the song played (0–1), moving while it plays. `held` pins it (while dragging). */
export function useProgress({ position, positionAt, duration, playing }: PlayerTiming, held: number | null = null): SharedValue<number> {
    const progress = useSharedValue(0);

    useLayoutEffect(() => {
        cancelAnimation(progress);
        if (held !== null) {
            progress.set(held);
            return;
        }
        if (duration <= 0) {
            progress.set(0);
            return;
        }
        const now = playing ? Math.min(duration, position + (Date.now() - positionAt) / 1000) : Math.min(duration, position);
        const from = now / duration;
        if (playing && now < duration) {
            progress.set(
                withSequence(
                    withTiming(from, { duration: 0 }),
                    withTiming(1, { duration: (duration - now) * 1000, easing: Easing.linear }),
                ),
            );
        } else {
            progress.set(from);
        }
    }, [progress, position, positionAt, duration, playing, held]);

    return progress;
}

/** A filled bar for `progress`, drawn with transforms (no layout per frame). */
export function ProgressFill({
    progress,
    width,
    height,
    color = colors.text,
}: {
    progress: SharedValue<number>;
    width: number;
    height: number;
    color?: string;
}) {
    const fillStyle = useAnimatedStyle(() => ({
        transform: [{ translateX: (progress.get() - 1) * width }],
    }));
    return <Animated.View style={[{ width: "100%", height, backgroundColor: color }, fillStyle]} />;
}

/** The thin bar along the bottom of the mini player. */
export function MiniProgress() {
    const progress = useProgress(usePlayerTiming());
    const [width, setWidth] = useState(0);

    return (
        <View style={styles.miniTrack} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
            <ProgressFill progress={progress} width={width} height={2} />
        </View>
    );
}

const styles = StyleSheet.create({
    miniTrack: { height: 2, backgroundColor: colors.border, overflow: "hidden" },
});
