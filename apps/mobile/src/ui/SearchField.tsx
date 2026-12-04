import type React from "react";
import { useRef } from "react";
import { Pressable, StyleSheet, TextInput, View, type StyleProp, type TextInputProps, type ViewStyle } from "react-native";
import { MaterialIcons } from "@expo/vector-icons";
import { colors } from "./theme";

interface SearchFieldProps extends Omit<TextInputProps, "style" | "value" | "onChangeText"> {
    value: string;
    onChangeText: (text: string) => void;
    style?: StyleProp<ViewStyle>;
}

/** A search box with a button that clears it (and keeps the keyboard up). */
export function SearchField({ value, onChangeText, style, ...props }: SearchFieldProps) {
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);

    return (
        <View style={[styles.box, style]}>
            <MaterialIcons name="search" size={20} color={colors.faint} />
            <TextInput
                ref={input}
                value={value}
                onChangeText={onChangeText}
                placeholderTextColor={colors.faint}
                style={styles.input}
                autoCorrect={false}
                returnKeyType="search"
                {...props}
            />
            {value.length > 0 && (
                <Pressable
                    onPress={() => {
                        onChangeText("");
                        input.current?.focus();
                    }}
                    hitSlop={10}
                    style={styles.clear}
                    accessibilityLabel="Clear the search"
                >
                    <MaterialIcons name="close" size={20} color={colors.muted} />
                </Pressable>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    box: {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        backgroundColor: colors.surface,
        borderRadius: 10,
        paddingLeft: 12,
        paddingRight: 6,
    },
    input: { flex: 1, color: colors.text, fontSize: 15, paddingVertical: 10 },
    clear: { padding: 4 },
});
