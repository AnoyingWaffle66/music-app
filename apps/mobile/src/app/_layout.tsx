import "../platform/storage";
import { useEffect } from "react";
import { View } from "react-native";
import { DarkTheme, Stack, ThemeProvider } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { startApp } from "../app-start";
import { useSettings } from "../settings";
import { Prompt } from "../ui/Prompt";
import { Toast } from "../ui/Toast";
import { TrackSheet } from "../ui/TrackSheet";
import { colors } from "../ui/theme";

const theme = {
    ...DarkTheme,
    colors: {
        ...DarkTheme.colors,
        background: colors.background,
        card: colors.background,
        primary: colors.accent,
        text: colors.text,
        border: colors.border,
    },
};

export default function RootLayout() {
    const joined = useSettings(state => state.server !== null);

    useEffect(() => startApp(), []);

    return (
        <GestureHandlerRootView style={{ flex: 1 }}>
            <SafeAreaProvider>
                <ThemeProvider value={theme}>
                    <StatusBar style="light" />
                    <Screens joined={joined} />
                </ThemeProvider>
            </SafeAreaProvider>
        </GestureHandlerRootView>
    );
}

/** Every screen, ending above Android's navigation buttons. */
function Screens({ joined }: { joined: boolean }) {
    const insets = useSafeAreaInsets();

    return (
        <View style={{ flex: 1, backgroundColor: colors.background, paddingBottom: insets.bottom }}>
            <Stack
                screenOptions={{
                    headerStyle: { backgroundColor: colors.background },
                    headerTintColor: colors.text,
                    contentStyle: { backgroundColor: colors.background },
                }}
            >
                <Stack.Protected guard={joined}>
                    <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
                    <Stack.Screen name="playlist/[id]" options={{ title: "" }} />
                    <Stack.Screen name="downloads" options={{ title: "Downloads" }} />
                    <Stack.Screen name="albums" options={{ title: "Albums" }} />
                    <Stack.Screen name="artists" options={{ title: "Artists" }} />
                    <Stack.Screen name="album/[key]" options={{ title: "" }} />
                    <Stack.Screen name="artist/[key]" options={{ title: "" }} />
                    <Stack.Screen name="deleted" options={{ title: "Deleted songs" }} />
                    <Stack.Screen name="spotify" options={{ title: "Import from Spotify" }} />
                    <Stack.Screen name="player" options={{
                            presentation: "transparentModal",
                            animation: "none",
                            headerShown: false,
                            // Clear, so the screen behind shows as the player slides away.
                            contentStyle: { backgroundColor: "transparent" },
                        }} />
                </Stack.Protected>
                <Stack.Protected guard={!joined}>
                    <Stack.Screen name="setup" options={{ headerShown: false }} />
                </Stack.Protected>
            </Stack>
            <TrackSheet />
            <Prompt />
            <Toast />
        </View>
    );
}
