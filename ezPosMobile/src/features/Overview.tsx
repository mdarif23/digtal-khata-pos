import { Text, View } from "react-native";
import type { Overview } from "../platform/client";
import { ui, teal } from "./ui";

export function OverviewPanel({ data }: { data: Overview }) {
  const money = (value: string) =>
    Number(value).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  return (
    <>
      <Text style={ui.heading}>Today · {data.day}</Text>
      {data.sales != null ? (
        <View style={[ui.card, { backgroundColor: teal, padding: 22 }]}>
          <Text style={[ui.label, { color: "#cff4e8" }]}>
            Net sales · {data.currency}
          </Text>
          <Text style={{ fontSize: 34, color: "white", fontWeight: "700" }}>
            {money(data.sales)}
          </Text>
        </View>
      ) : null}
      <View style={ui.wrap}>
        {(
          [
            ["Net profit today", data.profit],
            ["Outstanding dues", data.dues],
            ["Low stock", data.low],
            ["Out of stock", data.out],
          ] as const
        ).map(([label, v], i) =>
          v == null ? null : (
            <View
              key={label}
              style={[ui.card, { flexBasis: "45%", flexGrow: 1 }]}
            >
              <Text style={ui.label}>{label}</Text>
              <Text style={ui.heading}>{i < 2 ? money(v) : v}</Text>
            </View>
          ),
        )}
      </View>
      {data.orders !== null ? (
        <>
          <Text style={ui.heading}>Online orders</Text>
          <Text style={ui.detail}>
            {data.orders.length
              ? "Latest 30 at this branch"
              : "No online orders at this branch."}
          </Text>
          {data.orders.map((o, i) => (
            <View key={o.invoice + i} style={ui.card}>
              <Text style={ui.heading}>
                {o.invoice} · {data.currency} {money(o.total)}
              </Text>
              <Text style={ui.label}>
                {o.channel === "custom_storefront"
                  ? "Storefront"
                  : "WooCommerce"}{" "}
                · {o.payment}
              </Text>
              <Text style={ui.detail}>
                {o.status} · {o.fulfillment?.replaceAll("_", " ")}
              </Text>
            </View>
          ))}
        </>
      ) : null}
    </>
  );
}
