import "../platform/storage";
import { useEffect } from "react";
import { View } from "react-native";
import { DarkTheme, Stack, ThemeProvider } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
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
        <SafeAreaProvider>
            <ThemeProvider value={theme}>
                <StatusBar style="light" />
                <View style={{ flex: 1, backgroundColor: colors.background }}>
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
                            <Stack.Screen name="player" options={{ presentation: "modal", headerShown: false }} />
                            <Stack.Screen name="queue" options={{ presentation: "modal", title: "Queue" }} />
                        </Stack.Protected>
                        <Stack.Protected guard={!joined}>
                            <Stack.Screen name="setup" options={{ headerShown: false }} />
                        </Stack.Protected>
                    </Stack>
                    <TrackSheet />
                    <Prompt />
                    <Toast />
                </View>
            </ThemeProvider>
        </SafeAreaProvider>
    );
}
