import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { player } from "../playback/controller";
import { usePlayer } from "../playback/use-player";
import { Cover } from "./Cover";
import { colors } from "./theme";

/** The playing song above the tabs; opens the full player. */
export function MiniPlayer() {
    const { track, playing, loading, position, duration } = usePlayer();
    if (!track) return null;

    const progress = duration > 0 ? Math.min(1, position / duration) : 0;

    return (
        <Pressable onPress={() => router.push("/player")} style={styles.wrap}>
            <View style={styles.row}>
                <Cover trackId={track.id} size={42} />
                <View style={styles.text}>
                    <Text style={styles.title} numberOfLines={1}>
                        {track.title}
                    </Text>
                    <Text style={styles.subtitle} numberOfLines={1}>
                        {track.artist ?? "Unknown artist"}
                    </Text>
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
            <View style={styles.track}>
                <View style={[styles.fill, { width: `${progress * 100}%` }]} />
            </View>
        </Pressable>
    );
}

const styles = StyleSheet.create({
    wrap: {
        backgroundColor: colors.raised,
        marginHorizontal: 8,
        marginBottom: 6,
        borderRadius: 10,
        overflow: "hidden",
    },
    row: { flexDirection: "row", alignItems: "center", padding: 8, gap: 10 },
    text: { flex: 1, minWidth: 0 },
    title: { color: colors.text, fontSize: 14, fontWeight: "600" },
    subtitle: { color: colors.muted, fontSize: 12, marginTop: 1 },
    button: { width: 36, alignItems: "center" },
    track: { height: 2, backgroundColor: colors.border },
    fill: { height: 2, backgroundColor: colors.text },
});
