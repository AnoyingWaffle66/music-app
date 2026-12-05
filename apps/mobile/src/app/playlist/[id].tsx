import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, BackHandler, FlatList, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { LinearTransition } from "react-native-reanimated";
import ReorderableList, { reorderItems } from "react-native-reorderable-list";
import type { PlaybackSource, Track } from "@music/shared-types";
import { deletePlaylist, renamePlaylist, saveLikedEdits, savePlaylistEdits, useCollections } from "../../library/collections-store";
import { useLibrary } from "../../library/library-store";
import { LIKED_DOWNLOAD_ID, toggleDownload, useOffline } from "../../offline/downloads";
import { player } from "../../playback/controller";
import { usePlayerSelector } from "../../playback/use-player";
import { loadHistory, useHistory } from "../../server/history";
import { useSettings } from "../../settings";
import { Button } from "../../ui/Button";
import { EditRow } from "../../ui/EditRow";
import { useFastScroll } from "../../ui/FastScroll";
import { searchWords, trackMatches } from "../../ui/match-words";
import { SearchField } from "../../ui/SearchField";
import { songCount } from "../../ui/format";
import { promptText } from "../../ui/prompt-store";
import { colors } from "../../ui/theme";
import { ListTrackRow } from "../../ui/TrackRow";
import { useLatestCallback } from "../../ui/use-latest-callback";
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
    // Without a server every song is on the phone already, unless it syncs
    // with a computer that has more.
    const hasServer = useSettings(state => state.server !== null);
    const peer = useSettings(state => state.peer);
    const { kept, progress } = useOffline();
    const currentId = usePlayerSelector(snapshot => snapshot.track?.id);
    const canPlay = useCanPlay();
    /** While editing: the rows as edited, not yet saved. */
    const [draft, setDraft] = useState<Row[] | null>(null);
    const editing = draft !== null;
    const [filter, setFilter] = useState("");
    const list = useRef<FlatList<Row>>(null);
    const fastScroll = useFastScroll(list);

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
                plays
                    .map((play, index) => ({
                        key: `${index}-${play.playedAt}`,
                        trackId: play.trackId,
                    }))
                    // A song played several times in a row is listed once.
                    .filter((play, index, all) => index === 0 || all[index - 1].trackId !== play.trackId),
            );
        return rowsFor(
            (playlist?.entries ?? []).map(entry => ({
                key: entry.entryId,
                trackId: entry.trackId,
                entryId: entry.entryId,
            })),
        );
    }, [byId, isLiked, isHistory, likedTracks, plays, playlist]);

    // Searching within: play and Shuffle take the songs that match.
    const words = searchWords(filter);
    const filtering = words.length > 0;
    const shown = useMemo(() => (filtering ? rows.filter(row => trackMatches(row.track, words)) : rows), [rows, filter]); // eslint-disable-line react-hooks/exhaustive-deps

    const source: PlaybackSource = isLiked
        ? { kind: "liked", name }
        : isHistory
          ? { kind: "history", name }
          : { kind: "playlist", id, name };

    /** Plays the songs that can play now, from `row`. */
    const playFrom = (row: Row | null, shuffled = false) => {
        const playable = shown.filter(r => canPlay(r.track.id));
        if (playable.length === 0) return;
        const tracks = playable.map(r => r.track);
        if (shuffled) {
            void player.playShuffled(source, tracks);
            return;
        }
        const index = row ? Math.max(0, playable.indexOf(row)) : 0;
        void player.playSource(source, tracks, index);
    };

    const playRow = useLatestCallback((index: number) => playFrom(shown[index] ?? null));
    const playlistId = playlist?.id;
    const renderItem = useCallback(
        ({ item, index }: { item: Row; index: number }) => (
            <ListTrackRow
                track={item.track}
                index={index}
                current={item.track.id === currentId}
                downloaded={kept.has(item.track.id)}
                dimmed={!canPlay(item.track.id)}
                playlistId={playlistId}
                entryId={item.entryId}
                onPressIndex={playRow}
            />
        ),
        [currentId, kept, canPlay, playlistId, playRow],
    );

    const changed = draft !== null && (draft.length !== rows.length || draft.some((row, i) => row.key !== rows[i].key));

    const cancelEdit = () => {
        if (!changed) {
            setDraft(null);
            return;
        }
        Alert.alert("Discard changes?", undefined, [
            { text: "Keep editing", style: "cancel" },
            { text: "Discard", style: "destructive", onPress: () => setDraft(null) },
        ]);
    };

    const saveEdit = () => {
        if (!draft) return;
        if (changed) {
            if (playlist)
                void savePlaylistEdits(
                    playlist.id,
                    rows.map(row => row.entryId!),
                    draft.map(row => row.entryId!),
                );
            else if (isLiked)
                void saveLikedEdits(
                    rows.map(row => row.track.id),
                    draft.map(row => row.track.id),
                );
        }
        setDraft(null);
    };

    // Back while editing asks first, like Cancel.
    useEffect(() => {
        if (!editing) return;
        const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
            cancelEdit();
            return true;
        });
        return () => subscription.remove();
    });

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
                options={
                    editing
                        ? {
                              title: `Edit ${name}`,
                              headerBackVisible: false,
                              headerLeft: () => (
                                  <Pressable onPress={cancelEdit} hitSlop={10} style={styles.headerButton}>
                                      <Text style={styles.headerText}>Cancel</Text>
                                  </Pressable>
                              ),
                              headerRight: () => (
                                  <Pressable onPress={saveEdit} disabled={!changed} hitSlop={10} style={styles.headerButton}>
                                      <Text style={[styles.headerText, styles.save, !changed && { opacity: 0.4 }]}>Save</Text>
                                  </Pressable>
                              ),
                          }
                        : {
                              title: name,
                              headerBackVisible: true,
                              headerLeft: undefined,
                              headerRight:
                                  playlist || isLiked
                                      ? () => (
                                            <View style={{ flexDirection: "row", alignItems: "center", gap: 18 }}>
                                                <Pressable
                                                    onPress={() => {
                                                        // Editing works on the whole list.
                                                        setFilter("");
                                                        setDraft(rows);
                                                    }}
                                                    hitSlop={8}
                                                    disabled={rows.length === 0}
                                                >
                                                    <Text style={[styles.headerText, rows.length === 0 && { opacity: 0.4 }]}>Edit</Text>
                                                </Pressable>
                                                {playlist && (
                                                    <Pressable onPress={() => playlistMenu(playlist.id, playlist.name)} hitSlop={8}>
                                                        <MaterialIcons name="more-vert" size={24} color={colors.text} />
                                                    </Pressable>
                                                )}
                                            </View>
                                        )
                                      : undefined,
                          }
                }
            />
            {draft ? (
                <ReorderableList
                    data={draft}
                    keyExtractor={row => row.key}
                    onReorder={({ from, to }) => setDraft(current => (current ? reorderItems(current, from, to) : current))}
                    itemLayoutAnimation={LinearTransition.duration(180)}
                    renderItem={({ item }) => (
                        <EditRow
                            track={item.track}
                            onRemove={() => setDraft(current => current?.filter(row => row.key !== item.key) ?? null)}
                        />
                    )}
                    ListEmptyComponent={<Text style={styles.empty}>Every song removed. Save to empty it.</Text>}
                />
            ) : (
                <View style={{ flex: 1 }}>
                    <FlatList
                        ref={list}
                        {...fastScroll.listProps}
                        data={shown}
                        keyExtractor={row => row.key}
                        keyboardShouldPersistTaps="handled"
                        keyboardDismissMode="on-drag"
                        ListHeaderComponent={
                            <View style={styles.header}>
                                {rows.length > 0 && (
                                    <SearchField value={filter} onChangeText={setFilter} placeholder={`Search in ${name}`} />
                                )}
                                <Text style={styles.count}>
                                    {filtering ? `${shown.length} of ${songCount(rows.length)}` : songCount(rows.length)}
                                </Text>
                                <View style={styles.actions}>
                                    <Button
                                        title="Shuffle"
                                        kind="secondary"
                                        disabled={shown.length === 0}
                                        onPress={() => playFrom(null, true)}
                                        style={{ flex: 1 }}
                                    />
                                    <Button title="Play" disabled={shown.length === 0} onPress={() => playFrom(null)} style={{ flex: 1 }} />
                                </View>
                                {!isHistory && (hasServer || peer) && (
                                    <View style={styles.download}>
                                        <View style={{ flex: 1 }}>
                                            <Text style={styles.downloadTitle}>Download to this phone</Text>
                                            <Text style={styles.downloadMeta}>
                                                {downloaded
                                                    ? progress
                                                        ? `Downloading ${progress.done} of ${progress.total}…`
                                                        : `${keptCount} of ${rows.length} on this phone`
                                                    : hasServer
                                                      ? "Play without the server"
                                                      : "Play without your computer"}
                                            </Text>
                                        </View>
                                        <Switch
                                            value={downloaded}
                                            onValueChange={() => toggleDownload(id)}
                                            trackColor={{ true: colors.accent }}
                                            thumbColor={colors.text}
                                        />
                                    </View>
                                )}
                            </View>
                        }
                        ListEmptyComponent={
                            <Text style={styles.empty}>
                                {filtering
                                    ? "No songs match."
                                    : isHistory
                                    ? "Nothing played yet."
                                    : isLiked
                                      ? "Songs you like show up here."
                                      : "Add songs with a long press on any song."}
                            </Text>
                        }
                        renderItem={renderItem}
                    />
                    {fastScroll.overlay}
                </View>
            )}
        </>
    );
}

/** Rename or delete a playlist. */
function playlistMenu(id: string, name: string) {
    Alert.alert(name, undefined, [
        {
            text: "Rename",
            onPress: () => promptText("Rename playlist", "Name", name, value => renamePlaylist(id, value)),
        },
        {
            text: "Delete",
            style: "destructive",
            onPress: () =>
                Alert.alert(`Delete “${name}”?`, "It's deleted on every device.", [
                    { text: "Cancel", style: "cancel" },
                    {
                        text: "Delete",
                        style: "destructive",
                        onPress: () => {
                            router.back();
                            void deletePlaylist(id);
                        },
                    },
                ]),
        },
        { text: "Cancel", style: "cancel" },
    ]);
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
    headerButton: { paddingHorizontal: 4 },
    headerText: { color: colors.text, fontSize: 16, fontWeight: "500" },
    save: { color: colors.accent, fontWeight: "700" },
});
