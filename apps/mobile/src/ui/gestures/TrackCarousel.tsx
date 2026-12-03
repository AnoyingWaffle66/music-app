import { useLayoutEffect, useState, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { Track } from "@music/shared-types";
import { player } from "../../playback/controller";

const SPRING = { damping: 22, stiffness: 240, mass: 0.7 };
const noop = () => {};

interface Props {
    width: number;
    current: Track;
    previous: Track | null;
    next: Track | null;
    /** One panel: the current song, or a neighbour while swiping. */
    render: (track: Track) => ReactNode;
    style?: StyleProp<ViewStyle>;
    /** A swipe ended (the finger lifted after the strip moved). */
    onSwipeEnd?: () => void;
}

/** Where the current song sits on an endless strip, and what was either side of it. */
interface Place {
    id: string;
    slot: number;
    previousId: string | null;
    nextId: string | null;
}

/**
 * The current song between its neighbours, on an endless strip. Swiping
 * moves the strip with the finger; past a quarter of the width (or with a
 * flick) it settles on the neighbour, which then becomes the current song.
 * Each song's panel is keyed by the song and keeps its place on the strip,
 * so nothing is swapped when the song changes: the panel that slid in is
 * already the current one. Song changes made elsewhere (buttons, the lock
 * screen) slide the strip the same way.
 */
export function TrackCarousel({ width, current, previous, next, render, style, onSwipeEnd = noop }: Props) {
    const [place, setPlace] = useState<Place>({
        id: current.id,
        slot: 0,
        previousId: previous?.id ?? null,
        nextId: next?.id ?? null,
    });

    // A new current song: one step along the strip when it was a neighbour.
    let slot = place.slot;
    if (place.id !== current.id) {
        if (current.id === place.nextId) slot = place.slot + 1;
        else if (current.id === place.previousId) slot = place.slot - 1;
    }
    const previousId = previous?.id ?? null;
    const nextId = next?.id ?? null;
    if (place.id !== current.id || place.slot !== slot || place.previousId !== previousId || place.nextId !== nextId) {
        setPlace({ id: current.id, slot, previousId, nextId });
    }

    /** The strip's offset: -slot × width when resting on the current song. */
    const x = useSharedValue(-slot * width);
    const start = useSharedValue(0);
    const hasNext = next !== null;
    const hasPrevious = previous !== null;

    // After a swipe the strip is already here; otherwise slide to it.
    useLayoutEffect(() => {
        x.set(withTiming(-slot * width, { duration: 220 }));
    }, [slot, width, x]);

    const go = (direction: 1 | -1, rest: number) => {
        const before = player.getSnapshot().track?.id;
        void (direction === 1 ? player.next() : player.previous({ restart: false }));
        // Nothing changed (end of the queue): slide back.
        setTimeout(() => {
            if (player.getSnapshot().track?.id === before) x.set(withSpring(rest, SPRING));
        }, 400);
    };

    const pan = Gesture.Pan()
        .activeOffsetX([-12, 12])
        .failOffsetY([-14, 14])
        .onStart(() => {
            start.set(x.get());
        })
        .onUpdate(event => {
            let travel = event.translationX;
            if ((travel < 0 && !hasNext) || (travel > 0 && !hasPrevious)) travel *= 0.2;
            x.set(start.get() + travel);
        })
        .onEnd(event => {
            const rest = start.get();
            const travel = x.get() - rest;
            if (hasNext && (travel < -width * 0.25 || (event.velocityX < -700 && travel < 0))) {
                x.set(
                    withTiming(rest - width, { duration: 200 }, finished => {
                        if (finished) scheduleOnRN(go, 1, rest);
                    }),
                );
            } else if (hasPrevious && (travel > width * 0.25 || (event.velocityX > 700 && travel > 0))) {
                x.set(
                    withTiming(rest + width, { duration: 200 }, finished => {
                        if (finished) scheduleOnRN(go, -1, rest);
                    }),
                );
            } else {
                x.set(withSpring(rest, SPRING));
            }
        })
        .onFinalize((_event, success) => {
            if (success) scheduleOnRN(onSwipeEnd);
        });

    const stripStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));

    const panels: { track: Track; at: number }[] = [{ track: current, at: slot }];
    if (previous && previous.id !== current.id) panels.unshift({ track: previous, at: slot - 1 });
    if (next && next.id !== current.id && next.id !== previous?.id) panels.push({ track: next, at: slot + 1 });

    return (
        <GestureDetector gesture={pan}>
            <View style={[{ width, overflow: "hidden" }, style]}>
                <Animated.View style={[{ width }, stripStyle]}>
                    {/* Sizes the strip to one panel's height; the panels sit on top. */}
                    <View style={{ width, opacity: 0 }} pointerEvents="none">
                        {render(current)}
                    </View>
                    {panels.map(({ track, at }) => (
                        <View key={track.id} style={{ position: "absolute", top: 0, bottom: 0, width, left: at * width }}>
                            {render(track)}
                        </View>
                    ))}
                </Animated.View>
            </View>
        </GestureDetector>
    );
}
