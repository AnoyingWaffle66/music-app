import { useEffect, useLayoutEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useFrameCallback, useSharedValue, type SharedValue } from "react-native-reanimated";
import type { PlayerSnapshot } from "../playback/controller";
import { shallowEqual, usePlayerSelector } from "../playback/use-player";
import { colors } from "./theme";

/**
 * Where the song is, for progress bars. Only these components follow the
 * player's position ticks, so the screens around them don't re-render
 * twice a second. Between ticks the bar moves on by itself (on the UI
 * thread, a step at a time), and each tick, seek or pause puts it back in step.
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

/**
 * How finely the bar moves: in steps of 1/STEPS of the song, about a pixel
 * on a phone. Drawing only when it has moved a step (a few times a second)
 * instead of every frame keeps the bar nearly free to show.
 */
const STEPS = 1000;

/** The share of the song played (0–1), moving while it plays. `held` pins it (while dragging). */
export function useProgress({ position, positionAt, duration, playing }: PlayerTiming, held: number | null = null): SharedValue<number> {
    const progress = useSharedValue(0);
    /** Where the song was (s) at `anchorAt` (epoch ms), and its length: what the frame callback moves on from. */
    const anchor = useSharedValue({ position: 0, at: 0, duration: 0 });

    const ticker = useFrameCallback(() => {
        const { position: from, at, duration: length } = anchor.get();
        if (length <= 0) return;
        const now = Math.min(1, (from + (Date.now() - at) / 1000) / length);
        const stepped = Math.floor(now * STEPS) / STEPS;
        if (stepped !== progress.get()) progress.set(stepped);
    }, false);

    useLayoutEffect(() => {
        const moving = held === null && playing && duration > 0;
        ticker.setActive(false);
        if (held !== null) {
            progress.set(held);
            return;
        }
        if (duration <= 0) {
            progress.set(0);
            return;
        }
        const now = playing ? Math.min(duration, position + (Date.now() - positionAt) / 1000) : Math.min(duration, position);
        progress.set(now / duration);
        if (moving && now < duration) {
            anchor.set({ position: now, at: Date.now(), duration });
            ticker.setActive(true);
        }
    }, [progress, anchor, ticker, position, positionAt, duration, playing, held]);

    useEffect(() => () => ticker.setActive(false), [ticker]);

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
