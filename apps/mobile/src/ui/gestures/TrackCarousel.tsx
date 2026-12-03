import { useLayoutEffect, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { Track } from "@music/shared-types";
import { player } from "../../playback/controller";

const SPRING = { damping: 22, stiffness: 240, mass: 0.7 };

interface Props {
    width: number;
    current: Track;
    previous: Track | null;
    next: Track | null;
    /** One panel: the current song, or a neighbour while swiping. */
    render: (track: Track) => ReactNode;
    style?: StyleProp<ViewStyle>;
}

/**
 * The current song between its neighbours. Swiping moves all three with the
 * finger; past a quarter of the width (or with a flick) the neighbour slides
 * in and becomes the current song. With no neighbour on that side the panel
 * is empty and the swipe only gives a little.
 */
export function TrackCarousel({ width, current, previous, next, render, style }: Props) {
    const x = useSharedValue(0);
    const hasNext = next !== null;
    const hasPrevious = previous !== null;

    // The new song is in the middle panel by the time this runs: re-centre
    // without a visible jump.
    useLayoutEffect(() => {
        x.set(0);
    }, [current.id, x]);

    const go = (direction: 1 | -1) => {
        const before = player.getSnapshot().track?.id;
        void (direction === 1 ? player.next() : player.previous({ restart: false }));
        // Nothing changed (end of the queue): slide back.
        setTimeout(() => {
            if (player.getSnapshot().track?.id === before) x.set(withSpring(0, SPRING));
        }, 400);
    };

    const pan = Gesture.Pan()
        .activeOffsetX([-12, 12])
        .failOffsetY([-14, 14])
        .onUpdate(event => {
            let travel = event.translationX;
            if ((travel < 0 && !hasNext) || (travel > 0 && !hasPrevious)) travel *= 0.2;
            x.set(travel);
        })
        .onEnd(event => {
            const travel = x.value;
            if (hasNext && (travel < -width * 0.25 || (event.velocityX < -700 && travel < 0))) {
                x.set(
                    withTiming(-width, { duration: 200 }, finished => {
                        if (finished) scheduleOnRN(go, 1);
                    }),
                );
            } else if (hasPrevious && (travel > width * 0.25 || (event.velocityX > 700 && travel > 0))) {
                x.set(
                    withTiming(width, { duration: 200 }, finished => {
                        if (finished) scheduleOnRN(go, -1);
                    }),
                );
            } else {
                x.set(withSpring(0, SPRING));
            }
        });

    const stripStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.value - width }] }));

    return (
        <GestureDetector gesture={pan}>
            <View style={[{ width, overflow: "hidden" }, style]}>
                <Animated.View style={[{ flexDirection: "row", width: width * 3 }, stripStyle]}>
                    <View style={{ width }}>{previous && render(previous)}</View>
                    <View style={{ width }}>{render(current)}</View>
                    <View style={{ width }}>{next && render(next)}</View>
                </Animated.View>
            </View>
        </GestureDetector>
    );
}
