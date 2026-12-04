import { useEffect, useState } from "react";
import { Alert, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import type { DevicePlayback } from "@music/api-client";
import { useLibrary } from "../../library/library-store";
import { player } from "../../playback/controller";
import { livePosition, loadDevices, playHere, removeDevice, sendRemoteCommand, useDevices } from "../../server/devices";
import { Button } from "../../ui/Button";
import { Cover } from "../../ui/Cover";
import { formatTime } from "../../ui/format";
import { colors } from "../../ui/theme";

/** The other devices: what they play, Play here, and remote control. */
export default function DevicesScreen() {
    const { devices, loading, error } = useDevices();
    const others = devices.filter(device => !device.current).sort((a, b) => Number(b.online) - Number(a.online));
    const [, tick] = useState(0);

    useEffect(() => {
        void loadDevices();
        // Positions move while others play.
        const timer = setInterval(() => tick(n => n + 1), 1000);
        return () => clearInterval(timer);
    }, []);

    return (
        <FlatList
            data={others}
            keyExtractor={device => device.deviceId}
            contentContainerStyle={{ padding: 16, gap: 12 }}
            refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void loadDevices()} tintColor={colors.muted} />}
            ListHeaderComponent={
                <>
                    {error && <Text style={styles.error}>{error}</Text>}
                    <Text style={styles.note}>
                        To unpair this phone, use Leave this server in Settings. To unpair another device, such as a lost or
                        old one, tap Remove on it here; it doesn't need to be on hand.
                    </Text>
                </>
            }
            ListEmptyComponent={!loading ? <Text style={styles.empty}>No other devices are paired with the server yet.</Text> : undefined}
            renderItem={({ item }) => <DeviceCard device={item} />}
        />
    );
}

function DeviceCard({ device }: { device: DevicePlayback }) {
    const track = useLibrary(state => (device.state?.trackId ? state.byId.get(device.state.trackId) : undefined));
    const state = device.state;

    return (
        <View style={styles.card}>
            <View style={styles.cardHeader}>
                <MaterialIcons name="computer" size={20} color={device.online ? colors.accent : colors.faint} />
                <Text style={styles.deviceName} numberOfLines={1}>
                    {device.deviceName}
                </Text>
                <Text style={styles.presence}>{device.online ? "Online" : "Offline"}</Text>
                <Pressable onPress={() => askRemove(device)} hitSlop={8} style={({ pressed }) => pressed && { opacity: 0.6 }}>
                    <Text style={styles.remove}>Remove</Text>
                </Pressable>
            </View>

            {state?.trackId && track ? (
                <>
                    <View style={styles.nowPlaying}>
                        <Cover trackId={track.id} size={52} />
                        <View style={{ flex: 1 }}>
                            <Text style={styles.title} numberOfLines={1}>
                                {track.title}
                            </Text>
                            <Text style={styles.subtitle} numberOfLines={1}>
                                {track.artist ?? "Unknown artist"}
                            </Text>
                            <Text style={styles.subtitle}>
                                {state.playing ? "Playing" : "Paused"} · {formatTime(livePosition(state))} / {formatTime(state.duration)}
                            </Text>
                        </View>
                    </View>

                    {device.online && (
                        <View style={styles.controls}>
                            <Control icon="skip-previous" onPress={() => void sendRemoteCommand(device, { kind: "previous" })} />
                            <Control
                                icon={state.playing ? "pause" : "play-arrow"}
                                onPress={() => void sendRemoteCommand(device, { kind: "toggle" })}
                            />
                            <Control icon="skip-next" onPress={() => void sendRemoteCommand(device, { kind: "next" })} />
                        </View>
                    )}
                    <Button title="Play here" kind="secondary" onPress={() => void playHere(player, device)} />
                </>
            ) : (
                <Text style={styles.subtitle}>Not playing</Text>
            )}
        </View>
    );
}

function askRemove(device: DevicePlayback): void {
    Alert.alert(
        `Remove “${device.deviceName}”?`,
        "It loses access to the server right away. To use the server on it again, pair it with a new code.",
        [
            { text: "Cancel", style: "cancel" },
            { text: "Remove", style: "destructive", onPress: () => void removeDevice(device) },
        ],
    );
}

function Control({ icon, onPress }: { icon: keyof typeof MaterialIcons.glyphMap; onPress: () => void }) {
    return (
        <Pressable onPress={onPress} hitSlop={8} style={({ pressed }) => [styles.control, pressed && { opacity: 0.6 }]}>
            <MaterialIcons name={icon} size={30} color={colors.text} />
        </Pressable>
    );
}

const styles = StyleSheet.create({
    card: {
        backgroundColor: colors.surface,
        borderRadius: 12,
        padding: 14,
        gap: 12,
    },
    cardHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
    deviceName: { flex: 1, color: colors.text, fontSize: 16, fontWeight: "600" },
    presence: { color: colors.muted, fontSize: 12 },
    remove: { color: colors.danger, fontSize: 13, fontWeight: "500", marginLeft: 8 },
    note: { color: colors.muted, fontSize: 13, marginBottom: 4 },
    nowPlaying: { flexDirection: "row", gap: 12, alignItems: "center" },
    title: { color: colors.text, fontSize: 15, fontWeight: "500" },
    subtitle: { color: colors.muted, fontSize: 13, marginTop: 2 },
    controls: { flexDirection: "row", justifyContent: "center", gap: 32 },
    control: { padding: 4 },
    error: { color: colors.danger, marginBottom: 8 },
    empty: { color: colors.muted, textAlign: "center", marginTop: 32 },
});
