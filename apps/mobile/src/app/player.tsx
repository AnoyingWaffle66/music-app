import { ActivityIndicator, Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { setLiked, useCollections } from "../library/collections-store";
import { player } from "../playback/controller";
import { usePlayer } from "../playback/use-player";
import { Cover } from "../ui/Cover";
import { SeekBar } from "../ui/SeekBar";
import { colors } from "../ui/theme";
import { openTrackSheet } from "../ui/track-sheet";

export default function PlayerScreen() {
    const { track, playing, loading, position, duration, shuffle, looping, source } = usePlayer();
    const liked = useCollections(state => (track ? state.likedIds.has(track.id) : false));
    const { width } = useWindowDimensions();
    const coverSize = Math.min(width - 48, 420);

    return (
        <SafeAreaView style={styles.screen}>
            <View style={styles.top}>
                <Pressable onPress={() => router.back()} hitSlop={12}>
                    <MaterialIcons name="keyboard-arrow-down" size={32} color={colors.text} />
                </Pressable>
                <Text style={styles.source} numberOfLines={1}>
                    {source ? `Playing from ${source.name}` : ""}
                </Text>
                <Pressable onPress={() => track && openTrackSheet(track)} hitSlop={12} disabled={!track}>
                    <MaterialIcons name="more-vert" size={26} color={colors.text} />
                </Pressable>
            </View>

            {track ? (
                <View style={styles.body}>
                    <Cover trackId={track.id} size={coverSize} style={{ alignSelf: "center" }} />

                    <View style={styles.titleRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={styles.title} numberOfLines={2}>
                                {track.title}
                            </Text>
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

                    <SeekBar position={position} duration={duration} onSeek={seconds => void player.seek(seconds)} />

                    <View style={styles.controls}>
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
                        <Pressable onPress={() => player.setLooping(!looping)} hitSlop={10}>
                            <MaterialIcons name="repeat" size={26} color={looping ? colors.accent : colors.muted} />
                        </Pressable>
                    </View>

                    <Pressable onPress={() => router.push("/queue")} style={styles.queueButton}>
                        <MaterialIcons name="queue-music" size={22} color={colors.muted} />
                        <Text style={styles.queueText}>Queue</Text>
                    </Pressable>
                </View>
            ) : (
                <Text style={styles.nothing}>Nothing playing</Text>
            )}
        </SafeAreaView>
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
    source: { flex: 1, color: colors.muted, fontSize: 13, textAlign: "center" },
    body: { flex: 1, paddingHorizontal: 24, gap: 24, justifyContent: "center" },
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
    queueButton: {
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        alignSelf: "center",
        padding: 8,
    },
    queueText: { color: colors.muted, fontSize: 14 },
    nothing: { color: colors.muted, textAlign: "center", marginTop: 64 },
});
