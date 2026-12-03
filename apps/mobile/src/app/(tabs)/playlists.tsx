import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { createPlaylist, useCollections } from "../../library/collections-store";
import { LIKED_DOWNLOAD_ID } from "../../offline/downloads";
import { useSettings } from "../../settings";
import { Cover } from "../../ui/Cover";
import { songCount } from "../../ui/format";
import { promptText } from "../../ui/prompt-store";
import { colors } from "../../ui/theme";

/** Quick ways in, as one row of icons above the playlists. */
const SHORTCUTS = [
    {
        icon: "history",
        label: "Recently played",
        // Listening history is the server's, as on the desktop.
        server: true,
        open: () => router.push({ pathname: "/playlist/[id]", params: { id: "history" } }),
    },
    { icon: "album", label: "Albums", server: false, open: () => router.push("/albums") },
    { icon: "person", label: "Artists", server: false, open: () => router.push("/artists") },
] as const;

interface Row {
    id: string;
    name: string;
    count: number;
    coverTrackId: string | null;
    icon?: keyof typeof MaterialIcons.glyphMap;
}

export default function PlaylistsScreen() {
    const { playlists, likedTracks, pending } = useCollections();
    const downloaded = useSettings(state => state.downloadedPlaylists);
    const hasServer = useSettings(state => state.server !== null);

    const rows: Row[] = [
        {
            id: LIKED_DOWNLOAD_ID,
            name: "Liked Songs",
            count: likedTracks.length,
            coverTrackId: null,
            icon: "favorite",
        },
        ...[...playlists]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(p => ({
                id: p.id,
                name: p.name,
                count: p.entries.length,
                coverTrackId: p.entries[0]?.trackId ?? null,
            })),
    ];

    return (
        <FlatList
            data={rows}
            keyExtractor={row => row.id}
            ListHeaderComponent={
                <View style={styles.header}>
                    <Pressable
                        style={styles.newButton}
                        onPress={() =>
                            promptText("New playlist", "Name", "", async name => {
                                const playlist = await createPlaylist(name);
                                if (playlist) router.push(`/playlist/${playlist.id}`);
                            })
                        }
                    >
                        <MaterialIcons name="add" size={22} color={colors.text} />
                        <Text style={styles.newText}>New playlist</Text>
                    </Pressable>
                    <View style={styles.shortcuts}>
                        {SHORTCUTS.filter(shortcut => hasServer || !shortcut.server).map(shortcut => (
                            <Pressable
                                key={shortcut.icon}
                                onPress={shortcut.open}
                                accessibilityLabel={shortcut.label}
                                style={({ pressed }) => [styles.shortcut, pressed && { opacity: 0.6 }]}
                            >
                                <MaterialIcons name={shortcut.icon} size={28} color={colors.text} />
                            </Pressable>
                        ))}
                    </View>
                    {pending > 0 && (
                        <Text style={styles.pending}>{pending === 1 ? "1 change" : `${pending} changes`} waiting for the server</Text>
                    )}
                </View>
            }
            renderItem={({ item }) => (
                <Pressable
                    onPress={() => router.push(`/playlist/${item.id}`)}
                    style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
                >
                    {item.icon ? (
                        <View style={styles.iconCover}>
                            <MaterialIcons name={item.icon} size={26} color={colors.text} />
                        </View>
                    ) : (
                        <Cover trackId={item.coverTrackId} size={56} />
                    )}
                    <View style={{ flex: 1 }}>
                        <Text style={styles.name} numberOfLines={1}>
                            {item.name}
                        </Text>
                        <Text style={styles.meta}>
                            {downloaded.includes(item.id) ? "⤓ " : ""}
                            {songCount(item.count)}
                        </Text>
                    </View>
                </Pressable>
            )}
        />
    );
}

const styles = StyleSheet.create({
    header: { padding: 16, gap: 12 },
    shortcuts: { flexDirection: "row", gap: 12 },
    shortcut: {
        flex: 1,
        height: 56,
        borderRadius: 10,
        backgroundColor: colors.surface,
        alignItems: "center",
        justifyContent: "center",
    },
    newButton: {
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        backgroundColor: colors.surface,
        padding: 14,
        borderRadius: 10,
    },
    newText: { color: colors.text, fontSize: 15, fontWeight: "600" },
    pending: { color: colors.muted, fontSize: 12 },
    row: {
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        paddingHorizontal: 16,
        paddingVertical: 8,
    },
    iconCover: {
        width: 56,
        height: 56,
        borderRadius: 6,
        backgroundColor: colors.raised,
        alignItems: "center",
        justifyContent: "center",
    },
    name: { color: colors.text, fontSize: 16, fontWeight: "500" },
    meta: { color: colors.muted, fontSize: 13, marginTop: 2 },
});
