import {
  StyleSheet,
  Pressable,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from "react-native";
export const teal = "#006858",
  ink = "#152f35",
  muted = "#49636b";
export const ui = StyleSheet.create({
  frame: { flex: 1, backgroundColor: "#f4f7f7" },
  content: {
    width: "100%",
    maxWidth: 820,
    alignSelf: "center",
    padding: 20,
    gap: 15,
    paddingBottom: 36,
  },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
  title: { fontSize: 26, fontWeight: "700", color: ink, letterSpacing: -0.6 },
  heading: { fontSize: 18, fontWeight: "700", color: ink },
  brand: { fontSize: 23, fontWeight: "900", color: "#16663d", letterSpacing: -0.6 },
  label: { fontSize: 14, fontWeight: "600", color: muted },
  detail: { fontSize: 14, lineHeight: 20, color: muted },
  error: { color: "#972912", lineHeight: 21, fontSize: 15 },
  card: {
    borderWidth: 1,
    borderColor: "#dae5e5",
    borderRadius: 16,
    padding: 16,
    gap: 8,
    backgroundColor: "white",
  },
  input: {
    backgroundColor: "white",
    color: ink,
    borderColor: "#bdcecf",
    borderWidth: 1,
    borderRadius: 12,
    minHeight: 50,
    fontSize: 16,
    paddingHorizontal: 14,
  },
  button: {
    minHeight: 46,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    justifyContent: "center",
    alignItems: "center",
  },
});
export function Button({
  title,
  accessibilityLabel,
  onPress,
  quiet = false,
  disabled = false,
}: {
  title: string;
  accessibilityLabel?: string;
  onPress: () => void;
  quiet?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        ui.button,
        {
          backgroundColor: quiet ? "#dcefeb" : teal,
          opacity: disabled ? 0.45 : pressed ? 0.68 : 1,
        },
      ]}
    >
      <Text
        style={{
          color: quiet ? teal : "#fff",
          fontWeight: "700",
          fontSize: 15,
        }}
      >
        {title}
      </Text>
    </Pressable>
  );
}
export function Field({ label, ...props }: TextInputProps & { label: string }) {
  return (
    <View style={{ gap: 7 }}>
      <Text style={ui.label}>{label}</Text>
      <TextInput
        style={ui.input}
        accessibilityLabel={label}
        placeholderTextColor={muted}
        autoCapitalize="none"
        autoCorrect={false}
        {...props}
      />
    </View>
  );
}
