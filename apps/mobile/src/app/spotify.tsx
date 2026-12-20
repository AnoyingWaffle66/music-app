import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { MaterialIcons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import type { SpotifyLibrary, SpotifyStatus } from "@music/shared-types";
import { updateSettings, useSettings } from "../settings";
import {
    describeSpotifyError,
    SPOTIFY_DASHBOARD_URL,
    SPOTIFY_REDIRECT_URI,
    spotifyCancelConnect,
    spotifyConnect,
    spotifyDisconnect,
    spotifyLibrary,
    spotifyOnServer,
    spotifyStatus,
} from "../spotify/spotify-api";
import { MatchSheet } from "../online/MatchSheet";
import { Button } from "../ui/Button";
import { colors } from "../ui/theme";
import { notify } from "../ui/toast-store";
import {
    cancelAll,
    clearFinished,
    importFromSpotify,
    loadImports,
    retryItem,
    skipItem,
    useImports,
    type ImportItem,
} from "../spotify/import-store";

type Loaded =
    | { phase: "loading" }
    | { phase: "error"; message: string }
    | { phase: "disconnected"; clientId: string | null }
    | { phase: "ready"; status: SpotifyStatus; library: SpotifyLibrary };

/**
 * Import from Spotify, as on the desktop: choose Liked Songs and playlists;
 * what's missing is found online and downloaded. Without a server the phone
 * holds the Spotify login and downloads into its music folder; with one,
 * the server holds it (the phone can log in for it) and downloads.
 */
export default function SpotifyScreen() {
    const [loaded, setLoaded] = useState<Loaded>({ phase: "loading" });
    const [liked, setLiked] = useState(false);
    const [chosen, setChosen] = useState<Set<string>>(new Set());
    const [starting, setStarting] = useState(false);
    // Reading playlists from Spotify: leaving now would only confuse.
    const reading = useImports(state => state.fetching !== null);

    const load = useCallback(async () => {
        try {
            const status = await spotifyStatus();
            if (!status.connected) {
                setLoaded({ phase: "disconnected", clientId: status.clientId });
                return;
            }
            setLoaded({ phase: "ready", status, library: await spotifyLibrary() });
        } catch (error) {
            setLoaded({ phase: "error", message: describeSpotifyError(error) });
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
            const result = await importFromSpotify({ liked, playlists });
            notify(`${result.inLibrary} already in your library; ${result.queued} to download.`);
            setLiked(false);
            setChosen(new Set());
        } catch (error) {
            notify(`Couldn't start the import: ${describeSpotifyError(error)}`);
        } finally {
            setStarting(false);
        }
    };

    if (loaded.phase === "loading") return <ActivityIndicator style={{ marginTop: 48 }} color={colors.muted} />;
    if (loaded.phase === "disconnected") return <Connect knownClientId={loaded.clientId} onConnected={() => void load()} />;
    if (loaded.phase === "error") {
        return (
            <View style={styles.center}>
                <MaterialIcons name="link-off" size={44} color={colors.faint} />
                <Text style={styles.note}>{loaded.message}</Text>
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
                straight away; the rest are found online and downloaded{" "}
                {spotifyOnServer() ? "by the server" : "into this phone's music folder"}.
            </Text>

            <Button
                title="Go to downloads"
                kind="secondary"
                disabled={reading || starting}
                onPress={() => router.push("/downloads")}
            />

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
            <Button
                title="Disconnect Spotify"
                kind="secondary"
                onPress={() => void spotifyDisconnect().catch(() => undefined).then(() => load())}
                style={{ marginTop: 8 }}
            />
        </ScrollView>
    );
}

/**
 * Logging in to Spotify with the user's own Spotify app (Spotify only lets
 * apps like this one in for their owner's allowlist), as on the desktop:
 * its Client ID, and this redirect URI registered in it.
 */
function Connect({ knownClientId, onConnected }: { knownClientId: string | null; onConnected: () => void }) {
    const saved = useSettings(state => state.spotifyClientId);
    const [clientId, setClientId] = useState(saved ?? knownClientId ?? "");
    const [connecting, setConnecting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const connect = async () => {
        const id = clientId.trim();
        if (!id) return;
        updateSettings({ spotifyClientId: id });
        setConnecting(true);
        setError(null);
        try {
            await spotifyConnect(id);
            onConnected();
        } catch (failure) {
            const cancelled = typeof failure === "object" && failure !== null && "kind" in failure && failure.kind === "cancelled";
            if (!cancelled) setError(describeSpotifyError(failure));
        } finally {
            setConnecting(false);
        }
    };

    return (
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            <Text style={styles.note}>
                Spotify only lets apps like this one in through an app of your own. Make one at {SPOTIFY_DASHBOARD_URL} (its owner needs
                Premium), add this redirect URI to it, and paste its Client ID here. The desktop app can use the same one.
            </Text>
            <Pressable
                onPress={() => {
                    void Clipboard.setStringAsync(SPOTIFY_REDIRECT_URI);
                    notify("Copied");
                }}
                style={styles.copyRow}
            >
                <Text selectable style={styles.code}>
                    {SPOTIFY_REDIRECT_URI}
                </Text>
                <MaterialIcons name="content-copy" size={18} color={colors.muted} />
            </Pressable>
            <Button title="Open the Spotify dashboard" kind="secondary" onPress={() => void Linking.openURL(SPOTIFY_DASHBOARD_URL)} />
            <Text style={styles.section}>Client ID</Text>
            <TextInput
                value={clientId}
                onChangeText={setClientId}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="From your Spotify app's settings"
                placeholderTextColor={colors.faint}
                style={styles.input}
            />
            <Button
                title="Connect Spotify"
                busy={connecting}
                busyTitle="Waiting for Spotify…"
                disabled={!clientId.trim()}
                onPress={() => void connect()}
                style={{ marginTop: 8 }}
            />
            {connecting && <Button title="Cancel" kind="secondary" onPress={() => void spotifyCancelConnect()} />}
            {error && <Text style={styles.error}>{error}</Text>}
            {spotifyOnServer() && (
                <Text style={styles.note}>The login is handed to your server, which then runs imports for every device.</Text>
            )}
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
    const [matching, setMatching] = useState<ImportItem | null>(null);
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
                    <Pressable onPress={() => void retryItem(item.spotify.spotifyId)} hitSlop={8} style={styles.icon} accessibilityLabel="Retry">
                        <MaterialIcons name="refresh" size={22} color={colors.text} />
                    </Pressable>
                    <Pressable onPress={() => setMatching(item)} hitSlop={8} style={styles.icon} accessibilityLabel="Find match">
                        <MaterialIcons name="search" size={22} color={colors.text} />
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
            <MatchSheet item={matching} onClose={() => setMatching(null)} />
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
    copyRow: { flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: colors.surface, borderRadius: 8, padding: 10 },
    code: { flex: 1, color: colors.text, fontFamily: Platform.OS === "android" ? "monospace" : "Menlo", fontSize: 12 },
    input: {
        color: colors.text,
        fontSize: 15,
        backgroundColor: colors.surface,
        borderRadius: 10,
        paddingHorizontal: 14,
        paddingVertical: 12,
    },
    error: { color: colors.danger, fontSize: 14, lineHeight: 20 },
});
