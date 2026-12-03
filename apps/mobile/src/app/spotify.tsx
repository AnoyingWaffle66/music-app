import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { useFocusEffect } from "expo-router";
import type { SpotifyLibrary, SpotifyStatus } from "@music/shared-types";
import { describeServerError, serverClient } from "../server/session";
import { Button } from "../ui/Button";
import { colors } from "../ui/theme";
import { notify } from "../ui/toast-store";
import { cancelAll, clearFinished, loadImports, retryItem, skipItem, useImports, type ImportItem } from "../spotify/import-store";

type Loaded =
    | { phase: "loading" }
    | { phase: "error"; message: string }
    | { phase: "disconnected" }
    | { phase: "ready"; status: SpotifyStatus; library: SpotifyLibrary };

/**
 * Import from Spotify through the server's Spotify connection (made in the
 * desktop app): choose Liked Songs and playlists; the server finds and
 * downloads what's missing.
 */
export default function SpotifyScreen() {
    const [loaded, setLoaded] = useState<Loaded>({ phase: "loading" });
    const [liked, setLiked] = useState(false);
    const [chosen, setChosen] = useState<Set<string>>(new Set());
    const [starting, setStarting] = useState(false);

    const load = useCallback(async () => {
        try {
            const client = await serverClient();
            const status = await client.spotifyStatus();
            if (!status.connected) {
                setLoaded({ phase: "disconnected" });
                return;
            }
            setLoaded({ phase: "ready", status, library: await client.spotifyLibrary() });
        } catch (error) {
            setLoaded({ phase: "error", message: describeServerError(error) });
        }
    }, []);

    useFocusEffect(
        useCallback(() => {
            void load();
            void loadImports();
        }, [load]),
    );

    const start = async () => {
        if (loaded.phase !== "ready") return;
        setStarting(true);
        try {
            const playlists = loaded.library.playlists.filter(playlist => chosen.has(playlist.id));
            const result = await (await serverClient()).startImport({ liked, playlists });
            notify(`${result.inLibrary} already in your library; ${result.queued} to download.`);
            setLiked(false);
            setChosen(new Set());
            void loadImports();
        } catch (error) {
            notify(`Couldn't start the import: ${describeServerError(error)}`);
        } finally {
            setStarting(false);
        }
    };

    if (loaded.phase === "loading") return <ActivityIndicator style={{ marginTop: 48 }} color={colors.muted} />;
    if (loaded.phase === "error" || loaded.phase === "disconnected") {
        return (
            <View style={styles.center}>
                <MaterialIcons name="link-off" size={44} color={colors.faint} />
                <Text style={styles.note}>
                    {loaded.phase === "error"
                        ? loaded.message
                        : "Spotify isn't connected to your server yet. Connect it in the desktop app (Settings → Import from Spotify); this phone then uses the same connection."}
                </Text>
                <Button title="Try again" kind="secondary" onPress={() => void load()} />
            </View>
        );
    }

    const { status, library } = loaded;
    const toggle = (id: string) =>
        setChosen(previous => {
            const next = new Set(previous);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    return (
        <ScrollView contentContainerStyle={styles.content}>
            <Text style={styles.note}>
                Signed in to Spotify as {status.user?.displayName ?? status.user?.id ?? "you"}. Songs already in your library are added
                straight away; the rest are found online and downloaded by the server.
            </Text>

            <ImportProgress />

            <Text style={styles.section}>Choose what to import</Text>
            <Check label="Liked Songs" detail={`${library.likedCount} songs`} checked={liked} onPress={() => setLiked(!liked)} />
            {library.playlists.map(playlist => (
                <Check
                    key={playlist.id}
                    label={playlist.name}
                    detail={
                        playlist.importable
                            ? [playlist.trackCount !== null ? `${playlist.trackCount} songs` : null, playlist.ownerName].filter(Boolean).join(" · ")
                            : "Spotify only shares playlists you own or collaborate on"
                    }
                    disabled={!playlist.importable}
                    checked={chosen.has(playlist.id)}
                    onPress={() => toggle(playlist.id)}
                />
            ))}
            <Button
                title="Import"
                busy={starting}
                disabled={!liked && chosen.size === 0}
                onPress={() => void start()}
                style={{ marginTop: 8 }}
            />
        </ScrollView>
    );
}

function Check({
    label,
    detail,
    checked,
    disabled,
    onPress,
}: {
    label: string;
    detail: string;
    checked: boolean;
    disabled?: boolean;
    onPress: () => void;
}) {
    return (
        <Pressable onPress={onPress} disabled={disabled} style={({ pressed }) => [styles.check, (pressed || disabled) && { opacity: 0.5 }]}>
            <MaterialIcons name={checked ? "check-box" : "check-box-outline-blank"} size={24} color={checked ? colors.accent : colors.muted} />
            <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.label} numberOfLines={1}>
                    {label}
                </Text>
                <Text style={styles.detail} numberOfLines={1}>
                    {detail}
                </Text>
            </View>
        </Pressable>
    );
}

const WAITING: ImportItem["status"][] = ["pending", "matching", "downloading"];

/** What the server's import is doing, and the songs it couldn't match. */
function ImportProgress() {
    const items = useImports(state => state.items);
    const fetching = useImports(state => state.fetching);
    const { waiting, done, unmatched } = useMemo(() => {
        const all = Object.values(items);
        return {
            waiting: all.filter(item => WAITING.includes(item.status)).length,
            done: all.filter(item => item.status === "done").length,
            unmatched: all.filter(item => item.status === "unmatched" || item.status === "cancelled"),
        };
    }, [items]);

    if (!fetching && waiting === 0 && done === 0 && unmatched.length === 0) return null;

    return (
        <View style={styles.progress}>
            <Text style={styles.section}>Import</Text>
            {fetching && <Text style={styles.detail}>Reading “{fetching}” from Spotify…</Text>}
            <Text style={styles.label}>
                {waiting} to go · {done} done{unmatched.length > 0 ? ` · ${unmatched.length} not found` : ""}
            </Text>
            {unmatched.slice(0, 50).map(item => (
                <View key={item.spotify.spotifyId} style={styles.unmatched}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.label} numberOfLines={1}>
                            {item.spotify.title}
                        </Text>
                        <Text style={styles.detail} numberOfLines={1}>
                            {item.error ?? item.spotify.artists.join(", ")}
                        </Text>
                    </View>
                    <Pressable onPress={() => void retryItem(item.spotify.spotifyId)} hitSlop={8} style={styles.icon}>
                        <MaterialIcons name="refresh" size={22} color={colors.text} />
                    </Pressable>
                    <Pressable onPress={() => void skipItem(item.spotify.spotifyId)} hitSlop={8} style={styles.icon}>
                        <MaterialIcons name="close" size={22} color={colors.muted} />
                    </Pressable>
                </View>
            ))}
            <View style={styles.row}>
                {done + unmatched.length > 0 && <Button title="Clear finished" kind="secondary" onPress={() => void clearFinished()} />}
                {waiting > 0 && <Button title="Cancel all" kind="danger" onPress={() => void cancelAll()} />}
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    content: { padding: 16, gap: 10, paddingBottom: 32 },
    center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 32 },
    note: { color: colors.muted, fontSize: 13, lineHeight: 19, textAlign: "left" },
    section: {
        color: colors.muted,
        fontSize: 13,
        fontWeight: "700",
        textTransform: "uppercase",
        letterSpacing: 0.6,
        marginTop: 12,
    },
    check: { flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: 8 },
    label: { color: colors.text, fontSize: 15 },
    detail: { color: colors.muted, fontSize: 13, marginTop: 2 },
    progress: { gap: 8 },
    unmatched: { flexDirection: "row", alignItems: "center", gap: 8 },
    icon: { padding: 4 },
    row: { flexDirection: "row", gap: 10 },
});
