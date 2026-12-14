import { ImageResponse } from "next/og";
export const alt = "ezPos retail point of sale";
export default function Image() {
  return new ImageResponse(
    <div
      style={{
        background: "#121f43",
        color: "white",
        display: "flex",
        width: "100%",
        height: "100%",
        flexDirection: "column",
        padding: 90,
        fontSize: 80,
      }}
    >
      <div style={{ color: "#71e6be", marginBottom: 60 }}>ezPos</div>Retail
      point of sale
      <div style={{ fontSize: 45, marginTop: 30 }}>
        Sales · Stock · Customer dues
      </div>
    </div>,
    { width: 1200, height: 630 },
  );
}
