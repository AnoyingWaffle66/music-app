import { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, type StyleProp, type TextStyle } from "react-native";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

/** Space between the end of the text and its next pass. */
const GAP = 48;
/** Scrolling speed, px per second. */
const SPEED = 40;
/** The pause at the start of each pass. */
const PAUSE_MS = 1800;
/** Passes before it rests at the start (moving text costs a redraw every frame); a tap scrolls it again. */
const PASSES = 3;

/**
 * One line of text that, when it's too long to fit, scrolls sideways in a
 * loop instead of wrapping. Each pass runs on the UI thread; the pause
 * between passes is a timer, so nothing is drawn while it waits. After a
 * few passes it rests; tapping it scrolls it again.
 */
export function Marquee({ text, style }: { text: string; style?: StyleProp<TextStyle> }) {
    const [width, setWidth] = useState(0);
    const [textWidth, setTextWidth] = useState(0);
    const offset = useSharedValue(0);
    /** Bumped by a tap: scroll again. */
    const [round, setRound] = useState(0);
    const overflows = width > 0 && textWidth > width + 1;

    useEffect(() => {
        cancelAnimation(offset);
        offset.set(0);
        if (!overflows) return;
        const travel = textWidth + GAP;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let stopped = false;
        let passes = 0;

        const wait = () => {
            if (!stopped && passes++ < PASSES) timer = setTimeout(pass, PAUSE_MS);
        };
        // One pass: the second copy slides into the first's place, then
        // (seamlessly) back to the start, and the pause begins.
        const pass = () => {
            offset.set(
                withTiming(-travel, { duration: (travel / SPEED) * 1000, easing: Easing.linear }, finished => {
                    if (!finished) return;
                    offset.set(0);
                    scheduleOnRN(wait);
                }),
            );
        };
        wait();

        return () => {
            stopped = true;
            if (timer) clearTimeout(timer);
            cancelAnimation(offset);
        };
    }, [offset, overflows, textWidth, text, round]);

    const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: offset.get() }] }));

    return (
        <Pressable
            style={styles.clip}
            onLayout={event => setWidth(event.nativeEvent.layout.width)}
            onPress={() => setRound(value => value + 1)}
            disabled={!overflows}
        >
            {/* Not scrollable: it only lets the text take its natural width. */}
            <ScrollView horizontal scrollEnabled={false} showsHorizontalScrollIndicator={false}>
                {/* A texture: moving it doesn't redraw the text. */}
                <Animated.View style={[styles.row, rowStyle]} renderToHardwareTextureAndroid>
                    <Text style={style} numberOfLines={1} onLayout={event => setTextWidth(event.nativeEvent.layout.width)}>
                        {text}
                    </Text>
                    {overflows && (
                        <Text
                            style={[style, { marginLeft: GAP }]}
                            numberOfLines={1}
                            accessibilityElementsHidden
                            importantForAccessibility="no-hide-descendants"
                        >
                            {text}
                        </Text>
                    )}
                </Animated.View>
            </ScrollView>
        </Pressable>
    );
}

const styles = StyleSheet.create({
    clip: { overflow: "hidden" },
    row: { flexDirection: "row" },
});
