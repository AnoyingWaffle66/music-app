import { memo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { Image } from "expo-image";
import { MaterialIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import type { OnlineTrack, Track } from "@music/shared-types";
import { DurationDiff } from "../ui/DurationDiff";
import { formatTime } from "../ui/format";
import { colors } from "../ui/theme";
import { cancelDownload, isRestartable, startDownload, useDownloads } from "./download-store";
import { togglePreview, usePreview } from "./preview";

export const ONLINE_ROW_HEIGHT = 64;

const STATE_LABELS: Record<string, string> = {
    queued: "Queued",
    preparing: "Preparing",
    matching: "Finding the audio",
    downloading: "Downloading",
    tagging: "Saving",
    needsChoice: "Choose a video",
    failed: "Failed",
};

/**
 * A song found online: preview it (tap the cover), download it, or play it
 * if it's already in the library. With `onPick` it's a choice instead (a
 * match for an imported song): tapping picks it, and `expectedSeconds`
 * shows how far its length is from the wanted one.
 */
export const OnlineRow = memo(function OnlineRow({
    track,
    inLibrary,
    onPlay,
    onPick,
    expectedSeconds = null,
}: {
    track: OnlineTrack;
    inLibrary: Track | null;
    onPlay?: (track: Track) => void;
    onPick?: (track: OnlineTrack) => void;
    expectedSeconds?: number | null;
}) {
    const downloadJob = useDownloads(state => state.jobs[track.recordingId]);
    const job = onPick ? undefined : downloadJob;
    const previewing = usePreview(state => state.recordingId === track.recordingId);
    const previewLoading = usePreview(state => state.recordingId === track.recordingId && state.loading);
    const [coverFailed, setCoverFailed] = useState(false);
    // Only Deezer results have a 30-second preview.
    const hasPreview = track.source === "deezer";

    const details = [track.artistCredit, track.disambiguation, track.release?.title, track.release?.date?.slice(0, 4)]
        .filter(Boolean)
        .join(" · ");

    const status = job ? STATE_LABELS[job.state] + (job.progress !== null ? ` ${Math.round(job.progress * 100)}%` : "") : null;

    const action = () => {
        if (onPick) onPick(track);
        else if (inLibrary) onPlay?.(inLibrary);
        else if (job?.state === "needsChoice") router.push("/downloads");
        else if (!job || isRestartable(job)) void startDownload(track);
        else cancelDownload(track.recordingId);
    };

    return (
        <Pressable onPress={action} style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}>
            <Pressable
                onPress={hasPreview ? () => void togglePreview(track) : undefined}
                disabled={!hasPreview}
                hitSlop={6}
                style={styles.cover}
            >
                {track.coverUrl && !coverFailed ? (
                    <Image
                        source={{ uri: track.coverUrl }}
                        style={styles.image}
                        contentFit="cover"
                        recyclingKey={track.recordingId}
                        onError={() => setCoverFailed(true)}
                    />
                ) : (
                    <MaterialIcons name="music-note" size={20} color={colors.faint} />
                )}
                {hasPreview && (
                    <View style={[styles.previewBadge, previewing && styles.previewOn]}>
                        {previewLoading ? (
                            <ActivityIndicator size="small" color={colors.text} />
                        ) : (
                            <MaterialIcons name={previewing ? "stop" : "play-arrow"} size={18} color={colors.text} />
                        )}
                    </View>
                )}
            </Pressable>
            <View style={styles.text}>
                <Text style={styles.title} numberOfLines={1}>
                    {track.title}
                </Text>
                <Text style={[styles.subtitle, job?.state === "failed" && { color: colors.danger }]} numberOfLines={1}>
                    {status ?? details}
                </Text>
            </View>
            {track.lengthMs ? <Text style={styles.duration}>{formatTime(track.lengthMs / 1000)}</Text> : null}
            {onPick ? (
                <View style={styles.diff}>
                    <DurationDiff expected={expectedSeconds} actual={track.lengthMs ? track.lengthMs / 1000 : null} />
                    {inLibrary && <MaterialIcons name="check-circle" size={16} color={colors.accent} />}
                </View>
            ) : (
            <View style={styles.action}>
                {inLibrary ? (
                    <MaterialIcons name="check-circle" size={24} color={colors.accent} />
                ) : !job ? (
                    <MaterialIcons name="file-download" size={24} color={colors.text} />
                ) : job.state === "failed" ? (
                    <MaterialIcons name="refresh" size={24} color={colors.danger} />
                ) : job.state === "needsChoice" ? (
                    <MaterialIcons name="help-outline" size={24} color={colors.accent} />
                ) : (
                    <MaterialIcons name="close" size={22} color={colors.muted} />
                )}
            </View>
            )}
        </Pressable>
    );
});

const styles = StyleSheet.create({
    row: {
        height: ONLINE_ROW_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 16,
        gap: 12,
    },
    cover: {
        width: 46,
        height: 46,
        borderRadius: 4,
        backgroundColor: colors.raised,
        alignItems: "center",
        justifyContent: "center",
    },
    image: { width: 46, height: 46, borderRadius: 4 },
    previewBadge: {
        position: "absolute",
        right: -4,
        bottom: -4,
        width: 24,
        height: 24,
        borderRadius: 12,
        backgroundColor: "rgba(0,0,0,0.75)",
        alignItems: "center",
        justifyContent: "center",
    },
    previewOn: { backgroundColor: colors.accentFill },
    text: { flex: 1, minWidth: 0 },
    title: { color: colors.text, fontSize: 15, fontWeight: "500" },
    subtitle: { color: colors.muted, fontSize: 13, marginTop: 2 },
    duration: { color: colors.faint, fontSize: 12, fontVariant: ["tabular-nums"] },
    action: { width: 28, alignItems: "center" },
    diff: { minWidth: 40, alignItems: "flex-end", gap: 2 },
});
