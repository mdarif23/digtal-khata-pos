import { Text, View } from "react-native";
import { Button, ui } from "./ui";
export function Pad({
  value,
  setValue,
}: {
  value: string;
  setValue: (v: string) => void;
}) {
  return (
    <View style={{ gap: 6 }}>
      <Text
        style={[
          ui.title,
          {
            textAlign: "right",
            backgroundColor: "white",
            padding: 12,
            borderRadius: 12,
          },
        ]}
      >
        {value || "0"}
      </Text>
      {[
        ["1", "2", "3"],
        ["4", "5", "6"],
        ["7", "8", "9"],
        [".", "0", "⌫"],
      ].map((row) => (
        <View key={row[0]} style={ui.row}>
          {row.map((key) => (
            <View key={key} style={{ flex: 1 }}>
              <Button
                quiet
                title={key}
                onPress={() => {
                  if (key === "⌫") {
                    setValue(value.slice(0, -1));
                    return;
                  }
                  const next =
                    (key === "." && !value
                      ? "0"
                      : value === "0" && key !== "."
                        ? ""
                        : value) + key;
                  if (/^\d{1,8}(\.\d{0,2})?$/.test(next)) setValue(next);
                }}
              />
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}
