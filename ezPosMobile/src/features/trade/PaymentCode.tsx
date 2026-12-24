import { useMemo } from "react";
import { View } from "react-native";
import qr from "qrcode-generator";

export function Code({ value }: { value: string }) {
  return useMemo(() => {
    const q = qr(0, "M");
    q.addData(value);
    q.make();
    const n = q.getModuleCount(),
      size = Math.max(1, Math.floor(268 / (n + 8)));
    const runs = [];
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        if (!q.isDark(y, x)) continue;
        const start = x;
        while (x + 1 < n && q.isDark(y, x + 1)) x++;
        runs.push(
          <View
            key={y * n + start}
            style={{
              position: "absolute",
              top: (y + 4) * size,
              left: (start + 4) * size,
              width: (x - start + 1) * size,
              height: size,
              backgroundColor: "black",
            }}
          />,
        );
      }
    return (
      <View
        accessibilityLabel="Payment QR"
        style={{
          alignSelf: "center",
          backgroundColor: "white",
          width: (n + 8) * size,
          height: (n + 8) * size,
        }}
      >
        {runs}
      </View>
    );
  }, [value]);
}
