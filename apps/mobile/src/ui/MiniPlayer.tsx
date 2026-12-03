import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import type { Track } from "@music/shared-types";
import { MaterialIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { player, type PlayerSnapshot } from "../playback/controller";
import { shallowEqual, usePlayerSelector } from "../playback/use-player";
import { Cover } from "./Cover";
import { TrackCarousel } from "./gestures/TrackCarousel";
import { MiniProgress } from "./PlayerProgress";
import { colors } from "./theme";

const selectMini = ({ track, playing, loading, next, previous }: PlayerSnapshot) => ({ track, playing, loading, next, previous });

/** The playing song above the tabs; opens the full player. Swipe it sideways for the next or previous song. */
export function MiniPlayer() {
    const { track, playing, loading, next, previous } = usePlayerSelector(selectMini, shallowEqual);
    const [width, setWidth] = useState(0);
    if (!track) return null;

    return (
        <Pressable onPress={() => router.push("/player")} style={styles.wrap}>
            <View style={styles.row}>
                <View style={styles.swipe} onLayout={event => setWidth(Math.round(event.nativeEvent.layout.width))}>
                    {width > 0 && (
                        <TrackCarousel
                            width={width}
                            current={track}
                            previous={previous}
                            next={next}
                            render={song => <Song track={song} />}
                        />
                    )}
                </View>
                {loading ? (
                    <ActivityIndicator color={colors.text} style={styles.button} />
                ) : (
                    <Pressable onPress={() => player.toggle()} hitSlop={10} style={styles.button}>
                        <MaterialIcons name={playing ? "pause" : "play-arrow"} size={30} color={colors.text} />
                    </Pressable>
                )}
                <Pressable onPress={() => void player.next()} hitSlop={10} style={styles.button}>
                    <MaterialIcons name="skip-next" size={28} color={colors.text} />
                </Pressable>
            </View>
            <MiniProgress />
        </Pressable>
    );
}

function Song({ track }: { track: Track }) {
    return (
        <View style={styles.song}>
            <Cover trackId={track.id} size={42} />
            <View style={styles.text}>
                <Text style={styles.title} numberOfLines={1}>
                    {track.title}
                </Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                    {track.artist ?? "Unknown artist"}
                </Text>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    swipe: { flex: 1, minWidth: 0 },
    song: { flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 8, paddingVertical: 8 },
    wrap: {
        backgroundColor: colors.raised,
        marginHorizontal: 8,
        marginBottom: 6,
        borderRadius: 10,
        overflow: "hidden",
    },
    row: { flexDirection: "row", alignItems: "center", paddingRight: 8, gap: 10 },
    text: { flex: 1, minWidth: 0 },
    title: { color: colors.text, fontSize: 14, fontWeight: "600" },
    subtitle: { color: colors.muted, fontSize: 12, marginTop: 1 },
    button: { width: 36, alignItems: "center" },
});
