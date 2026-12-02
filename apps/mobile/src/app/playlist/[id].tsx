import { useEffect, useMemo, useState } from "react";
import { Alert, FlatList, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router, Stack, useLocalSearchParams } from "expo-router";
import type { PlaybackSource, Track } from "@music/shared-types";
import { deletePlaylist, movePlaylistEntry, renamePlaylist, useCollections } from "../../library/collections-store";
import { useLibrary } from "../../library/library-store";
import { LIKED_DOWNLOAD_ID, toggleDownload, useOffline } from "../../offline/downloads";
import { player } from "../../playback/controller";
import { usePlayer } from "../../playback/use-player";
import { loadHistory, useHistory } from "../../server/history";
import { useSettings } from "../../settings";
import { Button } from "../../ui/Button";
import { songCount } from "../../ui/format";
import { promptText } from "../../ui/prompt-store";
import { colors } from "../../ui/theme";
import { TrackRow } from "../../ui/TrackRow";
import { useCanPlay } from "../../ui/useCanPlay";

interface Row {
    key: string;
    track: Track;
    entryId?: string;
}

/** A playlist, Liked Songs ("liked") or Recently played ("history"). */
export default function CollectionScreen() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const byId = useLibrary(state => state.byId);
    const playlist = useCollections(state => state.playlists.find(p => p.id === id));
    const likedTracks = useCollections(state => state.likedTracks);
    const plays = useHistory(state => state.plays);
    const downloaded = useSettings(state => state.downloadedPlaylists.includes(id));
    const { kept, progress } = useOffline();
    const currentId = usePlayer().track?.id;
    const canPlay = useCanPlay();
    const [editing, setEditing] = useState(false);

    const isLiked = id === LIKED_DOWNLOAD_ID;
    const isHistory = id === "history";

    useEffect(() => {
        if (isHistory) void loadHistory();
    }, [isHistory]);

    const name = isLiked ? "Liked Songs" : isHistory ? "Recently played" : (playlist?.name ?? "");

    const rows: Row[] = useMemo(() => {
        const rowsFor = (items: { key: string; trackId: string; entryId?: string }[]) =>
            items.flatMap(item => {
                const track = byId.get(item.trackId);
                return track ? [{ key: item.key, track, entryId: item.entryId }] : [];
            });
        if (isLiked)
            return rowsFor(
                likedTracks.map(like => ({
                    key: like.trackId,
                    trackId: like.trackId,
                })),
            );
        if (isHistory)
            return rowsFor(
                plays.map((play, index) => ({
                    key: `${index}-${play.playedAt}`,
                    trackId: play.trackId,
                })),
            );
        return rowsFor(
            (playlist?.entries ?? []).map(entry => ({
                key: entry.entryId,
                trackId: entry.trackId,
                entryId: entry.entryId,
            })),
        );
    }, [byId, isLiked, isHistory, likedTracks, plays, playlist]);

    const source: PlaybackSource = isLiked
        ? { kind: "liked", name }
        : isHistory
          ? { kind: "history", name }
          : { kind: "playlist", id, name };

    /** Plays the songs that can play now, from `row`. */
    const playFrom = (row: Row | null, shuffled = false) => {
        const playable = rows.filter(r => canPlay(r.track.id));
        if (playable.length === 0) return;
        const tracks = playable.map(r => r.track);
        if (shuffled) {
            void player.playShuffled(source, tracks);
            return;
        }
        const index = row ? Math.max(0, playable.indexOf(row)) : 0;
        void player.playSource(source, tracks, index);
    };

    const move = (row: Row, by: number) => {
        if (!playlist || !row.entryId) return;
        const from = playlist.entries.findIndex(entry => entry.entryId === row.entryId);
        void movePlaylistEntry(playlist.id, row.entryId, from + by);
    };

    if (!isLiked && !isHistory && !playlist) {
        return (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
                <Stack.Screen options={{ title: "" }} />
                <Text style={{ color: colors.muted }}>This playlist was deleted.</Text>
            </View>
        );
    }

    const keptCount = rows.filter(row => kept.has(row.track.id)).length;

    return (
        <>
            <Stack.Screen
                options={{
                    title: name,
                    headerRight: playlist
                        ? () => (
                              <View style={{ flexDirection: "row", gap: 18 }}>
                                  <Pressable onPress={() => setEditing(e => !e)} hitSlop={8}>
                                      <MaterialIcons name={editing ? "check" : "swap-vert"} size={24} color={colors.text} />
                                  </Pressable>
                                  <Pressable
                                      onPress={() =>
                                          Alert.alert(playlist.name, undefined, [
                                              {
                                                  text: "Rename",
                                                  onPress: () =>
                                                      promptText("Rename playlist", "Name", playlist.name, value =>
                                                          renamePlaylist(playlist.id, value),
                                                      ),
                                              },
                                              {
                                                  text: "Delete",
                                                  style: "destructive",
                                                  onPress: () =>
                                                      Alert.alert(`Delete “${playlist.name}”?`, "It's deleted on every device.", [
                                                          { text: "Cancel", style: "cancel" },
                                                          {
                                                              text: "Delete",
                                                              style: "destructive",
                                                              onPress: () => {
                                                                  router.back();
                                                                  void deletePlaylist(playlist.id);
                                                              },
                                                          },
                                                      ]),
                                              },
                                              { text: "Cancel", style: "cancel" },
                                          ])
                                      }
                                      hitSlop={8}
                                  >
                                      <MaterialIcons name="more-vert" size={24} color={colors.text} />
                                  </Pressable>
                              </View>
                          )
                        : undefined,
                }}
            />
            <FlatList
                data={rows}
                keyExtractor={row => row.key}
                ListHeaderComponent={
                    <View style={styles.header}>
                        <Text style={styles.count}>{songCount(rows.length)}</Text>
                        <View style={styles.actions}>
                            <Button
                                title="Shuffle"
                                kind="secondary"
                                disabled={rows.length === 0}
                                onPress={() => playFrom(null, true)}
                                style={{ flex: 1 }}
                            />
                            <Button title="Play" disabled={rows.length === 0} onPress={() => playFrom(null)} style={{ flex: 1 }} />
                        </View>
                        {!isHistory && (
                            <View style={styles.download}>
                                <View style={{ flex: 1 }}>
                                    <Text style={styles.downloadTitle}>Download to this phone</Text>
                                    <Text style={styles.downloadMeta}>
                                        {downloaded
                                            ? progress
                                                ? `Downloading ${progress.done} of ${progress.total}…`
                                                : `${keptCount} of ${rows.length} on this phone`
                                            : "Play without the server"}
                                    </Text>
                                </View>
                                <Switch value={downloaded} onValueChange={() => toggleDownload(id)} trackColor={{ true: colors.accent }} />
                            </View>
                        )}
                    </View>
                }
                ListEmptyComponent={
                    <Text style={styles.empty}>
                        {isHistory
                            ? "Nothing played yet."
                            : isLiked
                              ? "Songs you like show up here."
                              : "Add songs with a long press on any song."}
                    </Text>
                }
                renderItem={({ item, index }) =>
                    editing && playlist ? (
                        <View style={styles.editRow}>
                            <Text style={styles.editTitle} numberOfLines={1}>
                                {item.track.title}
                            </Text>
                            <Pressable disabled={index === 0} onPress={() => move(item, -1)} hitSlop={6}>
                                <MaterialIcons name="arrow-upward" size={22} color={index === 0 ? colors.faint : colors.text} />
                            </Pressable>
                            <Pressable disabled={index === rows.length - 1} onPress={() => move(item, 1)} hitSlop={6}>
                                <MaterialIcons
                                    name="arrow-downward"
                                    size={22}
                                    color={index === rows.length - 1 ? colors.faint : colors.text}
                                />
                            </Pressable>
                        </View>
                    ) : (
                        <TrackRow
                            track={item.track}
                            current={item.track.id === currentId}
                            downloaded={kept.has(item.track.id)}
                            dimmed={!canPlay(item.track.id)}
                            context={playlist && item.entryId ? { playlistId: playlist.id, entryId: item.entryId } : undefined}
                            onPress={() => playFrom(item)}
                        />
                    )
                }
            />
        </>
    );
}

const styles = StyleSheet.create({
    header: { padding: 16, gap: 12 },
    count: { color: colors.muted, fontSize: 13 },
    actions: { flexDirection: "row", gap: 10 },
    download: {
        flexDirection: "row",
        alignItems: "center",
        backgroundColor: colors.surface,
        borderRadius: 10,
        padding: 12,
    },
    downloadTitle: { color: colors.text, fontSize: 15, fontWeight: "500" },
    downloadMeta: { color: colors.muted, fontSize: 12, marginTop: 2 },
    empty: {
        color: colors.muted,
        textAlign: "center",
        marginTop: 32,
        paddingHorizontal: 32,
    },
    editRow: {
        height: 52,
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 16,
        gap: 18,
    },
    editTitle: { flex: 1, color: colors.text, fontSize: 15 },
});
