import { Pressable, SectionList, StyleSheet, Text } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { player } from "../playback/controller";
import { usePlayer } from "../playback/use-player";
import { colors } from "../ui/theme";
import { TrackRow } from "../ui/TrackRow";
import type { Track } from "@music/shared-types";

type QueueItem =
    | { kind: "now"; key: string; track: Track }
    | { kind: "queued"; key: string; track: Track; entryId: string }
    | { kind: "next"; key: string; track: Track; index: number };

/** What plays next: songs queued by hand, then the rest of the source. */
export default function QueueScreen() {
    usePlayer(); // re-render on queue changes
    const queue = player.queue;
    const current = queue.getCurrentTrack();
    const queued = queue.getPriorityEntries();
    const tracks = queue.getTracks();
    const index = queue.getCurrentIndex();
    const upcoming = tracks.slice(index + 1).map((track, i) => ({ track, index: index + 1 + i }));

    const sections: { title: string; key: string; data: QueueItem[] }[] = [
        {
            title: "Now playing",
            key: "now",
            data: current ? [{ kind: "now", key: "now", track: current }] : [],
        },
        {
            title: "Queued",
            key: "queued",
            data: queued.map(entry => ({
                kind: "queued",
                key: entry.entryId,
                track: entry.track,
                entryId: entry.entryId,
            })),
        },
        {
            title: queue.getSource() ? `Next from ${queue.getSource()!.name}` : "Next",
            key: "next",
            data: upcoming.map(item => ({
                kind: "next",
                key: `next-${item.index}`,
                track: item.track,
                index: item.index,
            })),
        },
    ];
    const shown = sections.filter(section => section.data.length > 0);

    return (
        <SectionList
            sections={shown}
            keyExtractor={item => item.key}
            renderSectionHeader={({ section }) => <Text style={styles.header}>{section.title}</Text>}
            stickySectionHeadersEnabled={false}
            renderItem={({ item }) => (
                <TrackRow
                    track={item.track}
                    current={item.kind === "now"}
                    onPress={() => {
                        if (item.kind === "queued") void player.playQueued(item.entryId);
                        else if (item.kind === "next") void player.select(item.index);
                    }}
                />
            )}
            renderSectionFooter={({ section }) =>
                section.key === "queued" ? (
                    <Pressable onPress={() => queued.forEach(entry => player.removeQueued(entry.entryId))} style={styles.clear}>
                        <MaterialIcons name="clear-all" size={18} color={colors.muted} />
                        <Text style={styles.clearText}>Clear queued songs</Text>
                    </Pressable>
                ) : null
            }
        />
    );
}

const styles = StyleSheet.create({
    header: {
        color: colors.muted,
        fontSize: 13,
        fontWeight: "700",
        paddingHorizontal: 16,
        paddingTop: 20,
        paddingBottom: 6,
        textTransform: "uppercase",
    },
    clear: {
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 16,
        paddingVertical: 10,
    },
    clearText: { color: colors.muted, fontSize: 13 },
});
