import { useMemo } from "react";
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { artistKey, useAlbums, VARIOUS_ARTISTS } from "../../library/browse";
import { Cover } from "../../ui/Cover";
import { formatTime } from "../../ui/format";
import { SongList } from "../../ui/SongList";
import { colors } from "../../ui/theme";

/** One album: its cover, artist and songs in album order. */
export default function AlbumScreen() {
    const { key } = useLocalSearchParams<{ key: string }>();
    const albums = useAlbums();
    const album = useMemo(() => albums.find(candidate => candidate.key === key) ?? null, [albums, key]);
    const { width } = useWindowDimensions();

    if (!album) {
        return (
            <View style={styles.gone}>
                <Stack.Screen options={{ title: "" }} />
                <Text style={{ color: colors.muted }}>No songs from this album are in the library.</Text>
            </View>
        );
    }

    const seconds = album.tracks.reduce((sum, track) => sum + (track.duration ?? 0), 0);
    const canOpenArtist = album.artist !== VARIOUS_ARTISTS && album.artist !== "Unknown artist";

    return (
        <>
            <Stack.Screen options={{ title: "" }} />
            <SongList
                tracks={album.tracks}
                source={{ kind: "search", name: `“${album.name}”` }}
                header={
                    <View style={styles.top}>
                        <Cover albumArt={album.albumArt} trackId={album.tracks[0]?.id} size={Math.min(width * 0.6, 280)} />
                        <Text style={styles.name}>{album.name}</Text>
                        <Pressable
                            disabled={!canOpenArtist}
                            onPress={() => router.push({ pathname: "/artist/[key]", params: { key: artistKey(album.artist) } })}
                            hitSlop={8}
                        >
                            <Text style={[styles.artist, canOpenArtist && { color: colors.text }]}>{album.artist}</Text>
                        </Pressable>
                        <Text style={styles.meta}>{[album.year, seconds > 0 ? formatTime(seconds) : null].filter(Boolean).join(" · ")}</Text>
                    </View>
                }
            />
        </>
    );
}

const styles = StyleSheet.create({
    gone: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32 },
    top: { alignItems: "center", paddingHorizontal: 24, paddingTop: 8, gap: 6 },
    name: { color: colors.text, fontSize: 22, fontWeight: "700", textAlign: "center", marginTop: 12 },
    artist: { color: colors.muted, fontSize: 15, fontWeight: "500" },
    meta: { color: colors.faint, fontSize: 13 },
});
