import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, BackHandler, Pressable, StyleSheet, Text, View, useWindowDimensions, type GestureResponderEvent } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withDelay, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { setLiked, useCollections } from "../library/collections-store";
import { player, type PlayerSnapshot } from "../playback/controller";
import { shallowEqual, usePlayerSelector } from "../playback/use-player";
import { Cover } from "../ui/Cover";
import { Marquee } from "../ui/Marquee";
import { TrackCarousel } from "../ui/gestures/TrackCarousel";
import { QueuePanel } from "../ui/QueuePanel";
import { SeekBar } from "../ui/SeekBar";
import { SleepTimerButton } from "../ui/SleepTimer";
import { colors } from "../ui/theme";
import { searchFor } from "../ui/search-query";
import { openTrackSheet } from "../ui/track-sheet";
import { useAmbient } from "../ui/use-ambient";
import type { PlaybackSource } from "@music/shared-types";

/** Shows where the playing songs come from: their playlist, or the Songs tab (with the search). */
function openSource(source: PlaybackSource, close: () => void): void {
    close();
    setTimeout(() => {
        if (source.kind === "playlist" && source.id) router.push({ pathname: "/playlist/[id]", params: { id: source.id } });
        else if (source.kind === "liked") router.push({ pathname: "/playlist/[id]", params: { id: "liked" } });
        else if (source.kind === "history") router.push({ pathname: "/playlist/[id]", params: { id: "history" } });
        else {
            // Search sources are named “query”.
            searchFor(source.kind === "search" ? source.name.replace(/^“|”$/g, "") : "");
            router.navigate("/");
        }
    }, 250);
}

/** How far the player must be pulled down before letting go closes it. */
const CLOSE_DISTANCE = 120;
/** The share of the screen a swipe up must cover before letting go opens the queue. */
const OPEN_SHARE = 0.18;
const SPRING = { damping: 24, stiffness: 220, mass: 0.8 };
const SLIDE = { duration: 260, easing: Easing.out(Easing.cubic) };
/** Ambient mode: how the controls fade out (and the artwork drifts to the middle), and how they come back. */
const TO_AMBIENT = { duration: 900, easing: Easing.inOut(Easing.cubic) };
const FROM_AMBIENT = { duration: 350, easing: Easing.out(Easing.cubic) };
/** After a swipe, the skipped artwork finishes sliding out before everything moves back up. */
const SWIPE_SETTLE_MS = 250;

const selectPlayer = ({ track, playing, loading, shuffle, looping, repeatOne, source, next, previous }: PlayerSnapshot) => ({
    track,
    playing,
    loading,
    shuffle,
    looping,
    repeatOne,
    source,
    next,
    previous,
});

/**
 * The full player. It slides up over the app; pull it down to close it,
 * swipe up (anywhere but the artwork's sideways swipe) for the queue.
 */
export default function PlayerScreen() {
    // Not the position: only the seek bar follows that.
    const { track, playing, loading, shuffle, looping, repeatOne, source, next, previous } = usePlayerSelector(selectPlayer, shallowEqual);
    const liked = useCollections(state => (track ? state.likedIds.has(track.id) : false));
    const { width, height } = useWindowDimensions();
    const insets = useSafeAreaInsets();
    const coverSize = Math.min(width - 48, 420);
    const { ambient, hold, release } = useAmbient(playing);
    /** Whether the touch that ended ambient mode was a swipe (taken over by a gesture). */
    const swiped = useSharedValue(false);
    const releaseTouch = useCallback(
        (event: GestureResponderEvent) => {
            if (event.nativeEvent.touches.length > 0) return;
            swiped.set(false);
            release();
        },
        [release, swiped],
    );
    // A gesture that takes a touch over cancels it here, so the gesture says when it ends.
    const releaseSwipe = useCallback(() => {
        swiped.set(true);
        release();
    }, [release, swiped]);

    /** 1: controls shown; 0: ambient (controls faded, the artwork in the middle). */
    const controls = useSharedValue(1);
    useEffect(() => {
        controls.set(
            ambient ? withTiming(0, TO_AMBIENT) : withDelay(swiped.get() ? SWIPE_SETTLE_MS : 0, withTiming(1, FROM_AMBIENT)),
        );
    }, [ambient, controls, swiped]);
    const controlsStyle = useAnimatedStyle(() => ({ opacity: controls.get() }));
    const hidden = ambient ? "none" : "auto";

    // Where the artwork sits, to move it (with the title and progress) to the middle of the screen.
    const [screenHeight, setScreenHeight] = useState(height);
    const [bodyTop, setBodyTop] = useState(0);
    const [group, setGroup] = useState({ top: 0, height: 0 });
    const centred = screenHeight / 2 - (bodyTop + group.top + coverSize / 2);
    const room = screenHeight - insets.bottom - 16 - (bodyTop + group.top + group.height);
    const shift = Math.max(0, Math.min(centred, room));
    const groupStyle = useAnimatedStyle(() => ({ transform: [{ translateY: (1 - controls.get()) * shift }] }));

    /** The player's drop from its place: the screen's height when off screen. */
    const drop = useSharedValue(height);
    /** 0: queue hidden; 1: queue open. */
    const sheet = useSharedValue(0);
    const [queueOpen, setQueueOpen] = useState(false);
    /** The queue's list is built the first time it's pulled up, then kept. */
    const [queueBuilt, setQueueBuilt] = useState(false);
    const queueAsked = useSharedValue(false);
    const buildQueue = useCallback(() => setQueueBuilt(true), []);

    useEffect(() => {
        drop.set(withTiming(0, SLIDE));
    }, [drop]);

    const leave = useCallback(() => {
        if (router.canGoBack()) router.back();
    }, []);

    const close = useCallback(() => {
        drop.set(
            withTiming(height, { duration: 220, easing: Easing.in(Easing.cubic) }, finished => {
                if (finished) scheduleOnRN(leave);
            }),
        );
    }, [drop, height, leave]);

    const openQueue = useCallback(() => {
        setQueueBuilt(true);
        setQueueOpen(true);
        sheet.set(withSpring(1, SPRING));
        release();
    }, [sheet, release]);

    const closeQueue = useCallback(() => {
        setQueueOpen(false);
        sheet.set(withSpring(0, SPRING));
        // The queue's own gestures end touches out of sight: start the countdown afresh.
        release();
    }, [sheet, release]);

    useEffect(() => {
        const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
            if (queueOpen) closeQueue();
            else close();
            return true;
        });
        return () => subscription.remove();
    }, [queueOpen, close, closeQueue]);

    const pan = Gesture.Pan()
        .activeOffsetY([-12, 12])
        .failOffsetX([-18, 18])
        .onUpdate(event => {
            const travel = event.translationY;
            if (travel < 0) {
                if (!queueAsked.get()) {
                    queueAsked.set(true);
                    scheduleOnRN(buildQueue);
                }
                drop.set(0);
                sheet.set(Math.min(1, -travel / height));
            } else {
                sheet.set(0);
                drop.set(travel);
            }
        })
        .onEnd(event => {
            if (sheet.get() > 0) {
                const open = sheet.get() > OPEN_SHARE || event.velocityY < -600;
                scheduleOnRN(open ? openQueue : closeQueue);
            } else if (drop.get() > CLOSE_DISTANCE || event.velocityY > 800) {
                scheduleOnRN(close);
            } else {
                drop.set(withSpring(0, SPRING));
            }
        })
        .onFinalize((_event, success) => {
            if (success) scheduleOnRN(releaseSwipe);
        });

    const playerStyle = useAnimatedStyle(() => ({
        transform: [{ translateY: drop.get() }, { scale: 1 - sheet.get() * 0.06 }],
        opacity: 1 - sheet.get() * 0.5,
    }));
    const queueStyle = useAnimatedStyle(() => ({
        transform: [{ translateY: (1 - sheet.get()) * height + drop.get() }],
    }));

    return (
        <View
            style={StyleSheet.absoluteFill}
            onLayout={event => setScreenHeight(event.nativeEvent.layout.height)}
            onTouchStart={hold}
            onTouchEnd={releaseTouch}
        >
            <GestureDetector gesture={pan}>
                <Animated.View style={[styles.screen, { paddingTop: insets.top }, playerStyle]}>
                    <Animated.View style={[styles.top, controlsStyle]} pointerEvents={hidden}>
                        <Pressable onPress={close} hitSlop={12}>
                            <MaterialIcons name="keyboard-arrow-down" size={32} color={colors.text} />
                        </Pressable>
                        <Pressable style={styles.sourceBox} onPress={() => source && openSource(source, close)} disabled={!source}>
                            <Text style={styles.source} numberOfLines={1}>
                                {source ? `Playing from ${source.name}` : ""}
                            </Text>
                        </Pressable>
                        <Pressable onPress={() => track && openTrackSheet(track)} hitSlop={12} disabled={!track}>
                            <MaterialIcons name="more-vert" size={26} color={colors.text} />
                        </Pressable>
                    </Animated.View>

                    {track ? (
                        <View style={styles.body} onLayout={event => setBodyTop(event.nativeEvent.layout.y)}>
                            {/* The artwork, title and progress: in ambient mode they move to the middle of the screen. */}
                            <Animated.View
                                style={[styles.group, groupStyle]}
                                onLayout={event => {
                                    const { y, height: groupHeight } = event.nativeEvent.layout;
                                    setGroup(before =>
                                        before.top === y && before.height === groupHeight ? before : { top: y, height: groupHeight },
                                    );
                                }}
                            >
                                <TrackCarousel
                                    width={width}
                                    current={track}
                                    previous={previous}
                                    next={next}
                                    style={{ marginHorizontal: -24 }}
                                    onSwipeEnd={releaseSwipe}
                                    render={shown => <Cover trackId={shown.id} size={coverSize} style={{ alignSelf: "center" }} />}
                                />

                                <View style={styles.titleRow}>
                                    <View style={{ flex: 1 }}>
                                        <Marquee text={track.title} style={styles.title} />
                                        <Text style={styles.artist} numberOfLines={1}>
                                            {[track.artist, track.album].filter(Boolean).join(" · ") || "Unknown artist"}
                                        </Text>
                                    </View>
                                    <Pressable onPress={() => void setLiked(track.id, !liked)} hitSlop={10}>
                                        <MaterialIcons
                                            name={liked ? "favorite" : "favorite-border"}
                                            size={28}
                                            color={liked ? colors.accent : colors.text}
                                        />
                                    </Pressable>
                                </View>

                                <SeekBar />
                            </Animated.View>

                            <Animated.View style={[styles.controls, controlsStyle]} pointerEvents={hidden}>
                                <Pressable onPress={() => player.setShuffle(!shuffle)} hitSlop={10}>
                                    <MaterialIcons name="shuffle" size={26} color={shuffle ? colors.accent : colors.muted} />
                                </Pressable>
                                <Pressable onPress={() => void player.previous()} hitSlop={10}>
                                    <MaterialIcons name="skip-previous" size={44} color={colors.text} />
                                </Pressable>
                                <Pressable onPress={() => player.toggle()} style={styles.play}>
                                    {loading ? (
                                        <ActivityIndicator color="#000" />
                                    ) : (
                                        <MaterialIcons name={playing ? "pause" : "play-arrow"} size={40} color="#000" />
                                    )}
                                </Pressable>
                                <Pressable onPress={() => void player.next()} hitSlop={10}>
                                    <MaterialIcons name="skip-next" size={44} color={colors.text} />
                                </Pressable>
                                <Pressable
                                    onPress={() => player.cycleRepeat()}
                                    hitSlop={10}
                                    accessibilityLabel={repeatOne ? "Repeat this song" : looping ? "Repeat the queue" : "Repeat off"}
                                >
                                    <MaterialIcons
                                        name={repeatOne ? "repeat-one" : "repeat"}
                                        size={26}
                                        color={looping || repeatOne ? colors.accent : colors.muted}
                                    />
                                </Pressable>
                            </Animated.View>

                            <Animated.View style={[styles.extras, controlsStyle]} pointerEvents={hidden}>
                                <SleepTimerButton />
                                <Pressable onPress={openQueue} hitSlop={14} style={styles.queueButton} accessibilityLabel="Queue">
                                    <MaterialIcons name="queue-music" size={28} color={colors.muted} />
                                </Pressable>
                            </Animated.View>
                        </View>
                    ) : (
                        <Text style={styles.nothing}>Nothing playing</Text>
                    )}
                </Animated.View>
            </GestureDetector>

            <Animated.View style={[StyleSheet.absoluteFill, queueStyle]}>
                <QueuePanel
                    sheet={sheet}
                    height={height}
                    topInset={insets.top}
                    active={queueBuilt}
                    onOpen={openQueue}
                    onClose={closeQueue}
                />
            </Animated.View>
        </View>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    top: {
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 16,
        paddingVertical: 8,
        gap: 12,
    },
    sourceBox: { flex: 1 },
    source: { color: colors.muted, fontSize: 13, textAlign: "center" },
    body: { flex: 1, paddingHorizontal: 24, gap: 24, justifyContent: "center" },
    group: { gap: 24 },
    titleRow: { flexDirection: "row", alignItems: "center", gap: 16 },
    title: { color: colors.text, fontSize: 22, fontWeight: "700" },
    artist: { color: colors.muted, fontSize: 15, marginTop: 4 },
    controls: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
    },
    play: {
        width: 68,
        height: 68,
        borderRadius: 34,
        backgroundColor: colors.text,
        alignItems: "center",
        justifyContent: "center",
    },
    extras: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
    queueButton: { padding: 4 },
    nothing: { color: colors.muted, textAlign: "center", marginTop: 64 },
});
