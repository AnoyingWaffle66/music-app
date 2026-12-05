import { useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import {
    addPeerAddress,
    closePairing,
    joinPeerLibrary,
    leavePeerSync,
    openPairing,
    refreshPeerStatus,
    removePeerAddress,
    removePeerDevice,
    renamePeerDevice,
    startPeerNode,
    startPeerSync,
    usePeerSession,
    watchPairableDevices,
    type PeerDevice,
} from "../peer/peer-session";
import { useSettings } from "../settings";
import { Button } from "../ui/Button";
import { promptText } from "../ui/prompt-store";
import { notify } from "../ui/toast-store";
import { colors } from "../ui/theme";

/**
 * Sync devices: the phone and the person's computer (or other devices) on
 * the same network keep one library with no server. Opened from Settings.
 */
export default function PeerScreen() {
    const hasServer = useSettings(state => state.server !== null);
    const status = usePeerSession(state => state.status);

    useEffect(() => {
        if (!hasServer) void startPeerNode().catch(() => {});
    }, [hasServer]);

    return (
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
            <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
                <Text style={styles.note}>
                    Keep this phone and your computer in step with no server: playlists, likes and deleted songs sync whenever
                    they’re on the same Wi-Fi and the app is open. Download a playlist to keep its songs on the phone; the rest play
                    from the computer while it’s on.
                </Text>

                {hasServer ? (
                    <Text style={styles.note}>Not available while this phone uses a server: the server already keeps your devices in step.</Text>
                ) : status?.enabled ? (
                    <Enabled />
                ) : (
                    <NotEnabled />
                )}
            </ScrollView>
        </KeyboardAvoidingView>
    );
}

/** The last action's error, where it was pressed (not at the bottom of the page). */
function PeerError() {
    const error = usePeerSession(state => state.error);
    return error ? <Text style={styles.error}>{error}</Text> : null;
}

function NotEnabled() {
    const busy = usePeerSession(state => state.busy);
    const [pressed, setPressed] = useState<"join" | "start" | null>(null);
    const pairable = usePeerSession(state => state.pairable);
    const [address, setAddress] = useState("");
    const [code, setCode] = useState("");

    useEffect(() => watchPairableDevices(), []);

    const valid = address.trim() !== "" && code.replace(/[^A-Za-z0-9]/g, "").length === 8;

    return (
        <>
            <Section title="Join your computer">
                <Text style={styles.note}>
                    On the computer, open Settings › Sync devices and choose Add a device. Pick it below and type the code it shows.
                    This phone’s playlists and likes are added to that library.
                </Text>

                {pairable.length === 0 ? (
                    <Text style={styles.note}>Looking for devices showing a code on this network…</Text>
                ) : (
                    pairable.map(device => {
                        const chosen = address === device.address;
                        return (
                            <Pressable
                                key={device.deviceId}
                                onPress={() => setAddress(device.address)}
                                style={[styles.device, chosen && styles.chosen]}
                            >
                                <MaterialIcons name="computer" size={22} color={chosen ? colors.accent : colors.muted} />
                                <View style={{ flex: 1 }}>
                                    <Text style={styles.label}>{device.name || "Unnamed device"}</Text>
                                    <Text style={styles.meta}>{device.address}</Text>
                                </View>
                                {chosen && <MaterialIcons name="check" size={22} color={colors.accent} />}
                            </Pressable>
                        );
                    })
                )}

                <Text style={styles.label}>Address</Text>
                <TextInput
                    style={styles.input}
                    value={address}
                    onChangeText={setAddress}
                    placeholder="Pick a device above, or e.g. 192.168.1.20:47821"
                    placeholderTextColor={colors.faint}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    editable={!busy}
                />
                <Text style={styles.label}>Code</Text>
                <TextInput
                    style={[styles.input, styles.codeInput]}
                    value={code}
                    onChangeText={value => setCode(value.toUpperCase())}
                    placeholder="ABCD-EFGH"
                    placeholderTextColor={colors.faint}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    maxLength={9}
                    editable={!busy}
                />
                <Button
                    title="Join"
                    busy={busy}
                    disabled={!valid}
                    onPress={() => {
                        setPressed("join");
                        void joinPeerLibrary(address, code);
                    }}
                />
                {pressed === "join" && <PeerError />}
            </Section>

            <Section title="Or start here">
                <Text style={styles.note}>Starts a library on this phone from its playlists and likes, for your other devices to join.</Text>
                <Button
                    title="Start syncing"
                    kind="secondary"
                    disabled={busy}
                    onPress={() => {
                        setPressed("start");
                        void startPeerSync().then(ok => ok && notify("Syncing is on. Add a device next."));
                    }}
                />
                {pressed === "start" && <PeerError />}
            </Section>
        </>
    );
}

function Enabled() {
    const status = usePeerSession(state => state.status)!;
    const busy = usePeerSession(state => state.busy);
    const [address, setAddress] = useState("");
    const [addingAddress, setAddingAddress] = useState(false);

    useEffect(() => {
        const timer = setInterval(() => void refreshPeerStatus(), 10_000);
        return () => {
            clearInterval(timer);
            void closePairing();
        };
    }, []);

    const stop = () =>
        Alert.alert(
            "Stop syncing?",
            "This phone keeps its playlists, likes and downloaded songs. The other devices keep syncing with each other.",
            [
                { text: "Cancel", style: "cancel" },
                {
                    text: "Stop syncing",
                    style: "destructive",
                    onPress: () => void leavePeerSync().then(ok => ok && notify("Stopped syncing")),
                },
            ],
        );

    return (
        <>
            {!addingAddress && <PeerError />}
            {status.movedToServer && (
                <Section title="Moved to a server">
                    <Text style={styles.note}>
                        This library moved to a server ({status.movedToServer.host}). Stop syncing here, then join that server from
                        Settings › Server.
                    </Text>
                    <Button title="Stop syncing" kind="secondary" onPress={() => void leavePeerSync()} />
                </Section>
            )}

            <Section title="Devices">
                {status.devices.map(device => (
                    <DeviceRow key={device.id} device={device} />
                ))}
            </Section>

            <Section title="Add a device">
                {status.pairingCode ? (
                    <>
                        <Text style={styles.note}>On the other device, open Sync devices, pick this phone and enter:</Text>
                        <Text style={styles.code} selectable>
                            {status.pairingCode}
                        </Text>
                        <Text style={styles.note}>
                            This phone’s address: {status.addresses.join(" or ") || `port ${status.port}`}. The code works for 10
                            minutes.
                        </Text>
                        <Button title="Done" kind="secondary" onPress={() => void closePairing()} />
                    </>
                ) : (
                    <Button title="Show a code" kind="secondary" disabled={busy} onPress={() => void openPairing()} />
                )}
            </Section>

            <Section title="Devices can’t find each other?">
                <Text style={styles.note}>
                    Some networks keep devices from seeing each other. Add the computer’s address (shown under Add a device there).
                    This phone’s: {status.addresses.join(", ") || `port ${status.port}`}.
                </Text>
                {status.manualAddresses.map(saved => (
                    <View key={saved} style={styles.line}>
                        <Text style={styles.label}>{saved}</Text>
                        <Pressable onPress={() => void removePeerAddress(saved)} hitSlop={8}>
                            <MaterialIcons name="close" size={20} color={colors.muted} />
                        </Pressable>
                    </View>
                ))}
                <TextInput
                    style={styles.input}
                    value={address}
                    onChangeText={setAddress}
                    placeholder="e.g. 192.168.1.20:47821"
                    placeholderTextColor={colors.faint}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                />
                <Button
                    title="Add address"
                    kind="secondary"
                    disabled={!address.trim()}
                    onPress={() => {
                        setAddingAddress(true);
                        void addPeerAddress(address).then(ok => {
                            if (ok) setAddress("");
                            setAddingAddress(!ok);
                        });
                    }}
                />
                {addingAddress && <PeerError />}
            </Section>

            <Button title="Stop syncing" kind="danger" onPress={stop} />
        </>
    );
}

function syncText(device: PeerDevice): string {
    if (device.online) return "Online";
    if (!device.lastSyncAt) return "Not reached yet";
    return `Last synced ${new Date(device.lastSyncAt).toLocaleString()}`;
}

function DeviceRow({ device }: { device: PeerDevice }) {
    const remove = () =>
        Alert.alert(`Remove “${device.name}”?`, "It stops syncing with this library and keeps what it has.", [
            { text: "Cancel", style: "cancel" },
            { text: "Remove", style: "destructive", onPress: () => void removePeerDevice(device.id) },
        ]);

    return (
        <View style={styles.device}>
            <View style={[styles.dot, { backgroundColor: device.online ? colors.good : colors.faint }]} />
            <View style={{ flex: 1 }}>
                <Text style={styles.label}>
                    {device.name}
                    {device.thisDevice ? " (this phone)" : ""}
                </Text>
                {!device.thisDevice && <Text style={styles.meta}>{syncText(device)}</Text>}
            </View>
            {device.thisDevice ? (
                <Pressable
                    hitSlop={8}
                    onPress={() => promptText("Rename this phone", "Name", device.name, value => renamePeerDevice(value))}
                >
                    <MaterialIcons name="edit" size={20} color={colors.muted} />
                </Pressable>
            ) : (
                <Pressable hitSlop={8} onPress={remove}>
                    <MaterialIcons name="delete-outline" size={22} color={colors.muted} />
                </Pressable>
            )}
        </View>
    );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
    return (
        <View style={styles.section}>
            <Text style={styles.sectionTitle}>{title}</Text>
            {children}
        </View>
    );
}

const styles = StyleSheet.create({
    content: { padding: 16, gap: 16 },
    section: {
        gap: 12,
        padding: 16,
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.border,
        backgroundColor: colors.surface,
    },
    sectionTitle: { color: colors.text, fontSize: 17, fontWeight: "700" },
    label: { color: colors.text, fontSize: 15 },
    meta: { color: colors.muted, fontSize: 13 },
    note: { color: colors.muted, fontSize: 13, lineHeight: 19 },
    error: { color: colors.danger, fontSize: 14 },
    line: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 16 },
    device: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingVertical: 10,
        paddingHorizontal: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
    },
    chosen: { borderColor: colors.accent, backgroundColor: colors.raised },
    dot: { width: 10, height: 10, borderRadius: 5 },
    input: {
        color: colors.text,
        fontSize: 16,
        paddingVertical: 10,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.background,
    },
    codeInput: { fontSize: 20, letterSpacing: 4, fontWeight: "600" },
    code: { color: colors.text, fontSize: 32, fontWeight: "700", letterSpacing: 4, textAlign: "center" },
});
