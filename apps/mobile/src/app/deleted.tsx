import { useCallback } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import type { ServerDeletedSong } from "@music/api-client";
import { SERVER_TRASH_DAYS, forgetSong, loadDeletedSongs, restoreSong, useDeletedSongs } from "../library/deleted-songs";
import { useSettings } from "../settings";
import { searchFor } from "../ui/search-query";
import { colors } from "../ui/theme";

/** Deleted songs: put back from the server's trash (or Android's), find online again, or forget. */
export default function DeletedSongsScreen() {
    const songs = useDeletedSongs(state => state.songs);
    const loaded = useDeletedSongs(state => state.loaded);
    const hasServer = useSettings(state => state.server !== null);

    useFocusEffect(
        useCallback(() => {
            void loadDeletedSongs();
        }, []),
    );

    if (!loaded) return <ActivityIndicator style={{ marginTop: 48 }} color={colors.muted} />;

    return (
        <FlatList
            data={songs}
            keyExtractor={song => song.id}
            ListHeaderComponent={
                <Text style={styles.note}>
                    Deleted songs stay in {hasServer ? "the server’s" : "Android’s"} trash for {SERVER_TRASH_DAYS} days.
                    Restoring one puts it back in its playlists and Liked Songs.
                </Text>
            }
            ListEmptyComponent={<Text style={styles.empty}>No deleted songs.</Text>}
            renderItem={({ item }) => <DeletedRow song={item} />}
        />
    );
}

function DeletedRow({ song }: { song: ServerDeletedSong }) {
    const busy = useDeletedSongs(state => state.busy.has(song.id));
    const hasServer = useSettings(state => state.server !== null);
    const when = new Date(song.deletedAt).toLocaleDateString();

    const findOnline = () => {
        searchFor([song.artist, song.title].filter(Boolean).join(" "), "online");
        router.navigate("/");
    };

    const forget = () =>
        Alert.alert(
            `Forget “${song.title}”?`,
            hasServer
                ? "It's taken off this list and out of the server's trash. This can't be undone."
                : "It's taken off this list. Android empties its trash itself.",
            [
                { text: "Cancel", style: "cancel" },
                { text: "Forget", style: "destructive", onPress: () => void forgetSong(song) },
            ],
        );

    return (
        <View style={styles.row}>
            <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.title} numberOfLines={1}>
                    {song.title}
                </Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                    {[song.artist, `deleted ${when}`, song.inTrash ? null : "no longer in the trash"].filter(Boolean).join(" · ")}
                </Text>
            </View>
            {busy ? (
                <ActivityIndicator color={colors.muted} />
            ) : (
                <>
                    {song.inTrash ? (
                        <Pressable onPress={() => void restoreSong(song)} hitSlop={8} style={styles.action}>
                            <MaterialIcons name="restore" size={24} color={colors.accent} />
                        </Pressable>
                    ) : (
                        <Pressable onPress={findOnline} hitSlop={8} style={styles.action}>
                            <MaterialIcons name="travel-explore" size={24} color={colors.text} />
                        </Pressable>
                    )}
                    <Pressable onPress={forget} hitSlop={8} style={styles.action}>
                        <MaterialIcons name="delete-forever" size={24} color={colors.muted} />
                    </Pressable>
                </>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    note: { color: colors.muted, fontSize: 13, lineHeight: 19, padding: 16 },
    empty: { color: colors.muted, textAlign: "center", marginTop: 32 },
    row: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 16,
        height: 64,
    },
    title: { color: colors.text, fontSize: 15, fontWeight: "500" },
    subtitle: { color: colors.muted, fontSize: 13, marginTop: 2 },
    action: { padding: 6 },
});
