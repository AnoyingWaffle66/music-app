import { useCallback, useState, type ReactNode, type RefObject } from "react";
import { StyleSheet, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { colors } from "./theme";

/** What can be scrolled to an offset: a FlatList. */
interface Scrollable {
    scrollToOffset(params: { offset: number; animated?: boolean }): void;
}

/** The touch area around the handle: wide enough to hit with a thumb. */
const HIT_WIDTH = 48;
const HIT_HEIGHT = 72;
const THUMB_HEIGHT = 52;
/** Lists shorter than this many screens scroll fine without one. */
const MIN_SCREENS = 3;
const HIDE_AFTER_MS = 1500;

export interface FastScroll {
    /** Spread onto the list. */
    listProps: {
        onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
        onLayout: (event: LayoutChangeEvent) => void;
        onContentSizeChange: (width: number, height: number) => void;
        scrollEventThrottle: number;
        showsVerticalScrollIndicator: boolean;
    };
    /** Render after the list, in a container with `flex: 1`. */
    overlay: ReactNode;
}

/**
 * A handle on a long list's right edge that can be dragged to scroll
 * quickly, as on Android's own fast-scrolling lists. It shows while the list
 * scrolls and fades away after; hidden, it lets touches through (to the
 * rows' menu buttons).
 */
export function useFastScroll(list: RefObject<Scrollable | null>): FastScroll {
    const content = useSharedValue(0);
    const viewport = useSharedValue(0);
    const thumbY = useSharedValue(0);
    const dragStart = useSharedValue(0);
    const dragging = useSharedValue(false);
    const opacity = useSharedValue(0);

    const [enabled, setEnabled] = useState(false);
    const [shown, setShown] = useState(false);
    const [active, setActive] = useState(false);

    const long = useCallback(() => viewport.get() > 0 && content.get() > viewport.get() * MIN_SCREENS, [content, viewport]);

    /** Fades away a while after the last scroll; showing again cancels it. */
    const scheduleHide = useCallback(() => {
        opacity.set(
            withDelay(
                HIDE_AFTER_MS,
                withTiming(0, { duration: 250 }, finished => {
                    if (finished) scheduleOnRN(setShown, false);
                }),
            ),
        );
    }, [opacity]);

    const show = useCallback(() => {
        setShown(true);
        opacity.set(1);
        if (!dragging.get()) scheduleHide();
    }, [opacity, dragging, scheduleHide]);

    const onScroll = useCallback(
        (event: NativeSyntheticEvent<NativeScrollEvent>) => {
            const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
            content.set(contentSize.height);
            viewport.set(layoutMeasurement.height);
            if (dragging.get()) return;
            const track = Math.max(0, layoutMeasurement.height - HIT_HEIGHT);
            const scrollable = Math.max(1, contentSize.height - layoutMeasurement.height);
            thumbY.set(Math.min(1, Math.max(0, contentOffset.y / scrollable)) * track);
            if (long()) show();
        },
        [content, viewport, dragging, thumbY, long, show],
    );

    const onLayout = useCallback(
        (event: LayoutChangeEvent) => {
            viewport.set(event.nativeEvent.layout.height);
            setEnabled(long());
        },
        [viewport, long],
    );

    const onContentSizeChange = useCallback(
        (_: number, height: number) => {
            content.set(height);
            setEnabled(long());
        },
        [content, long],
    );

    const scrollList = useCallback((offset: number) => list.current?.scrollToOffset({ offset, animated: false }), [list]);
    const dragStarted = useCallback(() => {
        setActive(true);
        setShown(true);
        opacity.set(1);
    }, [opacity]);
    const dragEnded = useCallback(() => {
        setActive(false);
        scheduleHide();
    }, [scheduleHide]);

    const pan = Gesture.Pan()
        .minDistance(0)
        .onBegin(() => {
            dragging.set(true);
            dragStart.set(thumbY.value);
            scheduleOnRN(dragStarted);
        })
        .onUpdate(event => {
            const track = Math.max(0, viewport.value - HIT_HEIGHT);
            const y = Math.min(track, Math.max(0, dragStart.value + event.translationY));
            thumbY.set(y);
            const ratio = track > 0 ? y / track : 0;
            scheduleOnRN(scrollList, ratio * Math.max(1, content.value - viewport.value));
        })
        .onFinalize(() => {
            dragging.set(false);
            scheduleOnRN(dragEnded);
        });

    const handleStyle = useAnimatedStyle(() => ({ opacity: opacity.value, transform: [{ translateY: thumbY.value }] }));

    const overlay = enabled ? (
        <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
            <GestureDetector gesture={pan}>
                <Animated.View pointerEvents={shown ? "auto" : "none"} style={[styles.hit, handleStyle]} accessibilityLabel="Scroll quickly">
                    <View style={[styles.thumb, active && styles.thumbActive]} />
                </Animated.View>
            </GestureDetector>
        </View>
    ) : null;

    return {
        listProps: { onScroll, onLayout, onContentSizeChange, scrollEventThrottle: 16, showsVerticalScrollIndicator: false },
        overlay,
    };
}

const styles = StyleSheet.create({
    hit: {
        position: "absolute",
        top: 0,
        right: 0,
        width: HIT_WIDTH,
        height: HIT_HEIGHT,
        alignItems: "flex-end",
        justifyContent: "center",
        paddingRight: 4,
    },
    thumb: { width: 6, height: THUMB_HEIGHT, borderRadius: 3, backgroundColor: colors.muted },
    thumbActive: { width: 8, backgroundColor: colors.accent },
});
