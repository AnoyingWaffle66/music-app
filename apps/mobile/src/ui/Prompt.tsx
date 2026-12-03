import { useState } from "react";
import { Modal, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { closePrompt, usePrompt, type PromptOptions } from "./prompt-store";
import { colors } from "./theme";

export function Prompt() {
    const { title, label, value, onSubmit, seq, options } = usePrompt();
    return (
        <Modal visible={onSubmit !== null} transparent animationType="fade" onRequestClose={closePrompt}>
            <PromptBox key={seq} title={title} label={label} initial={value} onSubmit={onSubmit} options={options} />
        </Modal>
    );
}

function PromptBox({
    title,
    label,
    initial,
    onSubmit,
    options,
}: {
    title: string;
    label: string;
    initial: string;
    onSubmit: ((value: string) => void | Promise<void>) | null;
    options: PromptOptions;
}) {
    const [text, setText] = useState(initial);

    const submit = () => {
        const trimmed = text.trim();
        if (!trimmed || !onSubmit) return;
        closePrompt();
        void onSubmit(trimmed);
    };

    return (
        <View style={styles.backdrop}>
            <View style={styles.box}>
                <Text style={styles.title}>{title}</Text>
                <TextInput
                    value={text}
                    onChangeText={setText}
                    placeholder={label}
                    placeholderTextColor={colors.faint}
                    autoFocus
                    selectTextOnFocus
                    keyboardType={options.keyboard === "url" ? "url" : "default"}
                    autoCapitalize={options.keyboard === "url" ? "none" : "sentences"}
                    autoCorrect={options.keyboard !== "url"}
                    onSubmitEditing={submit}
                    style={styles.input}
                />
                <View style={styles.actions}>
                    <Pressable onPress={closePrompt} hitSlop={8}>
                        <Text style={styles.cancel}>Cancel</Text>
                    </Pressable>
                    <Pressable onPress={submit} hitSlop={8}>
                        <Text style={styles.ok}>{options.confirm ?? "Save"}</Text>
                    </Pressable>
                </View>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    backdrop: {
        flex: 1,
        backgroundColor: "rgba(0,0,0,0.6)",
        justifyContent: "center",
        padding: 32,
    },
    box: {
        backgroundColor: colors.surface,
        borderRadius: 14,
        padding: 20,
        gap: 16,
    },
    title: { color: colors.text, fontSize: 18, fontWeight: "600" },
    input: {
        color: colors.text,
        fontSize: 16,
        borderBottomWidth: 1,
        borderBottomColor: colors.accent,
        paddingVertical: 6,
    },
    actions: { flexDirection: "row", justifyContent: "flex-end", gap: 28 },
    cancel: { color: colors.muted, fontSize: 15, fontWeight: "600" },
    ok: { color: colors.accent, fontSize: 15, fontWeight: "600" },
});
