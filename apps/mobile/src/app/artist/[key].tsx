import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useArtist } from "../../library/browse";
import { Cover } from "../../ui/Cover";
import { SongList } from "../../ui/SongList";
import { colors } from "../../ui/theme";

const TILE = 132;

/** One artist: their albums, then all their songs. */
export default function ArtistScreen() {
    const { key, kind } = useLocalSearchParams<{ key: string; kind?: string }>();
    const { artist, albums, songs } = useArtist(key, kind === "album-artist" ? kind : "artist");

    if (!artist) {
        return (
            <View style={styles.gone}>
                <Stack.Screen options={{ title: "" }} />
                <Text style={{ color: colors.muted }}>No songs by this artist are in the library.</Text>
            </View>
        );
    }

    return (
        <>
            <Stack.Screen options={{ title: artist.name }} />
            <SongList
                tracks={songs}
                source={{ kind: "search", name: `“${artist.name}”` }}
                header={
                    albums.length > 0 && (
                        <View style={{ paddingTop: 8 }}>
                            <Text style={styles.section}>Albums</Text>
                            <FlatList
                                horizontal
                                data={albums}
                                keyExtractor={album => album.key}
                                showsHorizontalScrollIndicator={false}
                                contentContainerStyle={{ paddingHorizontal: 16, gap: 14 }}
                                renderItem={({ item }) => (
                                    <Pressable
                                        onPress={() => router.push({ pathname: "/album/[key]", params: { key: item.key } })}
                                        style={({ pressed }) => [{ width: TILE }, pressed && { opacity: 0.6 }]}
                                    >
                                        <Cover albumArt={item.albumArt} trackId={item.tracks[0]?.id} size={TILE} />
                                        <Text style={styles.album} numberOfLines={1}>
                                            {item.name}
                                        </Text>
                                        {item.year ? <Text style={styles.year}>{item.year}</Text> : null}
                                    </Pressable>
                                )}
                            />
                            <Text style={[styles.section, { marginTop: 16, marginBottom: -8 }]}>Songs</Text>
                        </View>
                    )
                }
            />
        </>
    );
}

const styles = StyleSheet.create({
    gone: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32 },
    section: {
        color: colors.muted,
        fontSize: 13,
        fontWeight: "700",
        textTransform: "uppercase",
        letterSpacing: 0.6,
        paddingHorizontal: 16,
        marginBottom: 10,
    },
    album: { color: colors.text, fontSize: 13, fontWeight: "600", marginTop: 6 },
    year: { color: colors.muted, fontSize: 12, marginTop: 1 },
});
