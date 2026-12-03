import { memo, useCallback, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import type { Track } from "@music/shared-types";
import { player } from "../playback/controller";
import { Cover } from "./Cover";
import { SwipeRow } from "./gestures/SwipeRow";
import { formatTime } from "./format";
import { colors } from "./theme";
import { openTrackSheet, type TrackContext } from "./track-sheet";

export const TRACK_ROW_HEIGHT = 64;

interface Props {
    track: Track;
    onPress: () => void;
    current?: boolean;
    /** Can't play: offline and not on the phone. */
    dimmed?: boolean;
    /** Kept on the phone for offline playlists. */
    downloaded?: boolean;
    context?: TrackContext;
    /**
     * Swipe left adds to the queue; `onRemove` also lets a swipe right
     * remove the row. `false` turns swiping off.
     */
    swipe?: false | { onRemove?: () => void };
    /** Shown at the right end instead of the ⋮ button (e.g. a drag handle). */
    trailing?: React.ReactNode;
}

export const TrackRow = memo(function TrackRow({ track, onPress, current, dimmed, downloaded, context, swipe, trailing }: Props) {
    const sheet = () => openTrackSheet(track, context);

    const row = (
        <Pressable
            onPress={onPress}
            onLongPress={sheet}
            style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }, dimmed && { opacity: 0.4 }]}
        >
            <Cover trackId={track.id} size={46} />
            <View style={styles.text}>
                <Text style={[styles.title, current && { color: colors.accent }]} numberOfLines={1}>
                    {track.title}
                </Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                    {downloaded ? "⤓ " : ""}
                    {[track.artist, track.album].filter(Boolean).join(" · ") || "Unknown artist"}
                </Text>
            </View>
            {track.duration ? <Text style={styles.duration}>{formatTime(track.duration)}</Text> : null}
            <Pressable onPress={sheet} hitSlop={12} style={styles.more}>
                <MaterialIcons name="more-vert" size={22} color={colors.muted} />
            </Pressable>
            {trailing}
        </Pressable>
    );

    if (swipe === false) return row;
    return (
        <SwipeRow height={TRACK_ROW_HEIGHT} onQueue={() => player.enqueue(track)} onRemove={swipe?.onRemove}>
            {row}
        </SwipeRow>
    );
});

type ListTrackRowProps = Omit<Props, "onPress" | "context"> & {
    index: number;
    /** Called with the row's index: one stable handler serves the whole list. */
    onPressIndex: (index: number) => void;
    playlistId?: string;
    entryId?: string;
};

/**
 * A TrackRow in a long list. Its props stay the same from render to render
 * unless the row itself changed, so `memo` skips it when the screen re-renders.
 */
export const ListTrackRow = memo(function ListTrackRow({ index, onPressIndex, playlistId, entryId, ...props }: ListTrackRowProps) {
    const onPress = useCallback(() => onPressIndex(index), [onPressIndex, index]);
    const context = useMemo(() => (playlistId && entryId ? { playlistId, entryId } : undefined), [playlistId, entryId]);
    return <TrackRow {...props} context={context} onPress={onPress} />;
});

const styles = StyleSheet.create({
    row: {
        height: TRACK_ROW_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 16,
        gap: 12,
    },
    text: { flex: 1, minWidth: 0 },
    title: { color: colors.text, fontSize: 15, fontWeight: "500" },
    subtitle: { color: colors.muted, fontSize: 13, marginTop: 2 },
    duration: {
        color: colors.faint,
        fontSize: 12,
        fontVariant: ["tabular-nums"],
    },
    more: { paddingLeft: 4 },
});
