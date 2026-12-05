import { useState } from "react";
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { router } from "expo-router";
import { MaterialIcons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { addToPlaylist, createPlaylist, removeFromPlaylist, setLiked, useCollections } from "../library/collections-store";
import { albumKey, artistKey, primaryArtist } from "../library/browse";
import { SERVER_TRASH_DAYS, deleteSong } from "../library/deleted-songs";
import { useFolder } from "../library/folder";
import { toggleKeepSong } from "../offline/downloads";
import { YOUTUBE_LINK, redownload } from "../online/download-store";
import { player } from "../playback/controller";
import { useSettings } from "../settings";
import { Cover } from "./Cover";
import { promptText } from "./prompt-store";
import { colors } from "./theme";
import { notify } from "./toast-store";
import { closeTrackSheet, useTrackSheet } from "./track-sheet";

/** Actions for a long-pressed song: queue, like, add to or remove from a playlist. */
export function TrackSheet() {
    const { track, context } = useTrackSheet();
    const liked = useCollections(state => (track ? state.likedIds.has(track.id) : false));
    const playlists = useCollections(state => state.playlists);
    const pinned = useSettings(state => (track ? state.keptSongs.includes(track.id) : false));
    const hasServer = useSettings(state => state.server !== null);
    const peer = useSettings(state => state.peer);
    // Songs in the music folder are on the phone already.
    const inFolder = useFolder(state => (track ? state.paths.has(track.id) : false));
    const [picking, setPicking] = useState(false);
    const insets = useSafeAreaInsets();

    const close = () => {
        setPicking(false);
        closeTrackSheet();
    };

    const act = (action: () => void) => () => {
        action();
        close();
    };

    return (
        <Modal visible={track !== null} transparent animationType="slide" onRequestClose={close}>
            <Pressable style={styles.backdrop} onPress={close} />
            {track && (
                <View style={[styles.sheet, { paddingBottom: insets.bottom + 12 }]}>
                    <View style={styles.header}>
                        <Cover trackId={track.id} size={48} />
                        <View style={{ flex: 1 }}>
                            <Text style={styles.title} numberOfLines={1}>
                                {track.title}
                            </Text>
                            <Text style={styles.subtitle} numberOfLines={1}>
                                {track.artist ?? "Unknown artist"}
                            </Text>
                        </View>
                    </View>

                    {picking ? (
                        <ScrollView style={{ maxHeight: 360 }}>
                            <Item
                                icon="add"
                                label="New playlist…"
                                onPress={() => {
                                    const id = track.id;
                                    close();
                                    promptText("New playlist", "Name", "", async name => {
                                        const playlist = await createPlaylist(name);
                                        if (playlist) await addToPlaylist(playlist.id, [id]);
                                    });
                                }}
                            />
                            {playlists.map(playlist => (
                                <Item
                                    key={playlist.id}
                                    icon="queue-music"
                                    label={playlist.name}
                                    onPress={act(() => void addToPlaylist(playlist.id, [track.id]))}
                                />
                            ))}
                        </ScrollView>
                    ) : (
                        <>
                            <Item icon="playlist-play" label="Play next" onPress={act(() => player.enqueueNext(track))} />
                            <Item icon="queue" label="Add to queue" onPress={act(() => player.enqueue(track))} />
                            <Item
                                icon={liked ? "favorite" : "favorite-border"}
                                label={liked ? "Remove from Liked Songs" : "Add to Liked Songs"}
                                onPress={act(() => void setLiked(track.id, !liked))}
                            />
                            <Item icon="playlist-add" label="Add to playlist…" onPress={() => setPicking(true)} />
                            {!inFolder && (
                                <Item
                                    icon={pinned ? "offline-pin" : "download-for-offline"}
                                    label={pinned ? "Stop keeping on this phone" : "Keep on this phone"}
                                    onPress={act(() => toggleKeepSong(track.id))}
                                />
                            )}
                            {context.playlistId && context.entryId && (
                                <Item
                                    icon="remove-circle-outline"
                                    label="Remove from this playlist"
                                    onPress={act(() => void removeFromPlaylist(context.playlistId!, context.entryId!))}
                                />
                            )}
                            {track.artist && (
                                <Item
                                    icon="person"
                                    label={`Go to ${primaryArtist(track.artist) ?? track.artist}`}
                                    onPress={act(() =>
                                        router.push({ pathname: "/artist/[key]", params: { key: artistKey(primaryArtist(track.artist) ?? track.artist!) } }),
                                    )}
                                />
                            )}
                            {track.album && (
                                <Item
                                    icon="album"
                                    label={`Go to ${track.album}`}
                                    onPress={act(() => router.push({ pathname: "/album/[key]", params: { key: albumKey(track.album!) } }))}
                                />
                            )}
                            <Item
                                icon="autorenew"
                                label="Re-download from YouTube…"
                                onPress={() => {
                                    const song = track;
                                    close();
                                    promptText(
                                        `Re-download “${song.title}”`,
                                        "https://www.youtube.com/watch?v=…",
                                        "",
                                        url => {
                                            if (!YOUTUBE_LINK.test(url)) {
                                                notify("That isn't a YouTube link.");
                                                return;
                                            }
                                            void redownload(song, url);
                                        },
                                        { confirm: "Re-download", keyboard: "url" },
                                    );
                                }}
                            />
                            <Item
                                icon="delete-outline"
                                label="Delete from library…"
                                onPress={() => {
                                    const song = track;
                                    close();
                                    // Android asks itself before anything goes to its trash.
                                    if (!hasServer && (inFolder || !peer)) {
                                        void deleteSong(song);
                                        return;
                                    }
                                    if (!hasServer) {
                                        Alert.alert(
                                            `Delete “${song.title}”?`,
                                            "It's on your other devices: they move it to their trash. Playlists and Liked keep it under Deleted songs.",
                                            [
                                                { text: "Cancel", style: "cancel" },
                                                { text: "Delete", style: "destructive", onPress: () => void deleteSong(song) },
                                            ],
                                        );
                                        return;
                                    }
                                    Alert.alert(
                                        `Delete “${song.title}” from the server?`,
                                        `It's removed for every device and kept in the server's trash for ${SERVER_TRASH_DAYS} days. Restore it from Settings → Deleted songs.`,
                                        [
                                            { text: "Cancel", style: "cancel" },
                                            { text: "Delete", style: "destructive", onPress: () => void deleteSong(song) },
                                        ],
                                    );
                                }}
                            />
                        </>
                    )}
                </View>
            )}
        </Modal>
    );
}

function Item({ icon, label, onPress }: { icon: keyof typeof MaterialIcons.glyphMap; label: string; onPress: () => void }) {
    return (
        <Pressable onPress={onPress} style={({ pressed }) => [styles.item, pressed && { backgroundColor: colors.raised }]}>
            <MaterialIcons name={icon} size={22} color={colors.text} />
            <Text style={styles.itemLabel}>{label}</Text>
        </Pressable>
    );
}

const styles = StyleSheet.create({
    backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)" },
    sheet: {
        backgroundColor: colors.surface,
        borderTopLeftRadius: 16,
        borderTopRightRadius: 16,
        paddingTop: 8,
    },
    header: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        padding: 16,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.border,
    },
    title: { color: colors.text, fontSize: 16, fontWeight: "600" },
    subtitle: { color: colors.muted, fontSize: 13, marginTop: 2 },
    item: {
        flexDirection: "row",
        alignItems: "center",
        gap: 16,
        paddingHorizontal: 20,
        paddingVertical: 14,
    },
    itemLabel: { color: colors.text, fontSize: 15 },
});
