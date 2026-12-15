import { it, expect } from "vitest";
import { bestZone } from "./purchase-options";
const zones = ["*", "Outside Dhaka", "Dhaka", "Savar", "North", "Dhaka/North", "Dhaka"]
  .map((a, i) => ({ id: i + 1, areas: [a] }))
  .reverse();
it("prefers explicit district/area and resolves ties by oldest ID", () => {
  expect(bestZone(zones, " DHAKA ", " North ", "Savar")).toBe(6);
  expect(bestZone(zones, "Dhaka", "", "Savar")).toBe(4);
  expect(bestZone(zones, "Dhaka", "", "")).toBe(3);
});
it("limits fallback coverage to the configured district rules", () => {
  expect(bestZone(zones, "Khulna", "", "")).toBe(2);
  expect(bestZone(zones, "ঢাকা", "", "")).toBe(1);
  expect(bestZone(zones, "", "", "")).toBeUndefined();
  expect(bestZone([{ id: 2, areas: ["Outside Dhaka"] }], "Dhaka", "", "")).toBeUndefined();
});
