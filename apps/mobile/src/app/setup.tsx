import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { MaterialIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { cancelSetup, joinServer, SETUP_ON_DESKTOP, useSession } from "../server/session";
import { useSettings } from "../settings";
import { Button } from "../ui/Button";
import { notify } from "../ui/toast-store";
import { colors } from "../ui/theme";

/**
 * Joining the user's server: the one the desktop app set up. Opened from
 * Settings; the phone works without one. Once joined, its own playlists,
 * likes and music-folder songs go to the server (see server/sync.ts).
 */
export default function SetupScreen() {
    const setup = useSession(state => state.setup);
    const joined = useSettings(state => state.server !== null);

    useEffect(() => {
        if (joined && router.canGoBack()) router.back();
    }, [joined]);
    const [host, setHost] = useState("");
    const [port, setPort] = useState("22");
    const [user, setUser] = useState("");
    const [password, setPassword] = useState("");

    const working = setup.phase === "working";
    const form = { host, port: Number(port) || 22, user, password };
    const join = () => void joinServer(form);

    return (
        <SafeAreaView style={styles.screen} edges={["left", "right"]}>
            <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
                <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
                    <Text style={styles.heading}>Join your music server</Text>

                    <View style={styles.notice}>
                        <MaterialIcons name="desktop-windows" size={22} color={colors.accent} />
                        <Text style={styles.noticeText}>
                            {SETUP_ON_DESKTOP} The phone signs in over SSH (for example through Tailscale), gets its own key, and pairs by
                            itself. Its playlists, likes and music-folder songs are copied to the server.
                        </Text>
                    </View>

                    <Field
                        label="Address"
                        hint="Tailscale name, hostname or IP"
                        value={host}
                        onChangeText={setHost}
                        autoCapitalize="none"
                        autoCorrect={false}
                        keyboardType="url"
                    />
                    <Field label="SSH port" value={port} onChangeText={setPort} keyboardType="number-pad" />
                    <Field
                        label="Username"
                        hint="Your account on that computer"
                        value={user}
                        onChangeText={setUser}
                        autoCapitalize="none"
                        autoCorrect={false}
                    />
                    <Field
                        label="Password"
                        hint="Used once to add this phone's key; never saved"
                        value={password}
                        onChangeText={setPassword}
                        secureTextEntry
                        autoCapitalize="none"
                        onSubmitEditing={join}
                    />

                    {setup.phase === "confirmHostKey" ? (
                        <View style={styles.confirm}>
                            <Text style={styles.confirmTitle}>Is this your server?</Text>
                            <Text style={styles.errorText}>{setup.message}</Text>
                            <Text selectable style={styles.code}>
                                {setup.fingerprint}
                            </Text>
                            <Text style={styles.small}>Only continue if the fingerprints match.</Text>
                            <View style={styles.confirmActions}>
                                <Button title="Cancel" kind="secondary" onPress={cancelSetup} style={{ flex: 1 }} />
                                <Button
                                    title="It's my server"
                                    onPress={() => void joinServer(form, setup.fingerprint)}
                                    style={{ flex: 1 }}
                                />
                            </View>
                        </View>
                    ) : (
                        <Button title="Join" onPress={join} busy={working} style={{ marginTop: 8 }} />
                    )}
                    {working && <Text style={styles.step}>{setup.step}</Text>}

                    {setup.phase === "error" && (
                        <View style={styles.error}>
                            <Text style={styles.errorText}>{setup.message}</Text>
                            {setup.publicKey && (
                                <View style={{ gap: 10, marginTop: 10 }}>
                                    <Text style={styles.small}>
                                        Run this on a computer that can already log in to the server, then press Join again:
                                    </Text>
                                    <Text selectable style={styles.code}>
                                        {`echo '${setup.publicKey}' >> ~/.ssh/authorized_keys`}
                                    </Text>
                                    <Pressable
                                        onPress={() => {
                                            void Clipboard.setStringAsync(`echo '${setup.publicKey}' >> ~/.ssh/authorized_keys`);
                                            notify("Copied");
                                        }}
                                        style={styles.copy}
                                    >
                                        <MaterialIcons name="content-copy" size={16} color={colors.text} />
                                        <Text style={styles.copyText}>Copy command</Text>
                                    </Pressable>
                                </View>
                            )}
                        </View>
                    )}
                </ScrollView>
            </KeyboardAvoidingView>
        </SafeAreaView>
    );
}

function Field({ label, hint, ...input }: { label: string; hint?: string } & React.ComponentProps<typeof TextInput>) {
    return (
        <View style={styles.field}>
            <Text style={styles.label}>{label}</Text>
            <TextInput {...input} placeholder={hint} placeholderTextColor={colors.faint} style={styles.input} />
        </View>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { padding: 24, gap: 16 },
    heading: {
        color: colors.text,
        fontSize: 26,
        fontWeight: "700",
    },
    notice: {
        flexDirection: "row",
        gap: 12,
        backgroundColor: colors.surface,
        borderRadius: 12,
        padding: 14,
        borderLeftWidth: 3,
        borderLeftColor: colors.accent,
    },
    noticeText: { flex: 1, color: colors.text, fontSize: 14, lineHeight: 20 },
    field: { gap: 6 },
    label: { color: colors.muted, fontSize: 13, fontWeight: "600" },
    input: {
        color: colors.text,
        fontSize: 16,
        backgroundColor: colors.surface,
        borderRadius: 10,
        paddingHorizontal: 14,
        paddingVertical: 12,
    },
    step: { color: colors.muted, textAlign: "center" },
    error: {
        backgroundColor: colors.surface,
        borderRadius: 12,
        padding: 14,
        borderLeftWidth: 3,
        borderLeftColor: colors.danger,
    },
    errorText: { color: colors.text, fontSize: 14, lineHeight: 20 },
    confirm: {
        gap: 12,
        backgroundColor: colors.surface,
        borderRadius: 12,
        padding: 14,
        borderLeftWidth: 3,
        borderLeftColor: colors.accent,
    },
    confirmTitle: { color: colors.text, fontSize: 16, fontWeight: "700" },
    confirmActions: { flexDirection: "row", gap: 10 },
    small: { color: colors.muted, fontSize: 13 },
    code: {
        color: colors.text,
        fontFamily: Platform.OS === "android" ? "monospace" : "Menlo",
        fontSize: 12,
        backgroundColor: colors.background,
        padding: 10,
        borderRadius: 8,
    },
    copy: {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        alignSelf: "flex-start",
        backgroundColor: colors.raised,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 16,
    },
    copyText: { color: colors.text, fontSize: 13, fontWeight: "600" },
});
