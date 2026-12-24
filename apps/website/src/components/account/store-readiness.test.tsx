import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { it, expect, vi } from "vitest";
import { ReadinessPanel } from "./store-readiness";
import type { StorefrontDetail, StoreReadiness } from "@/lib/api/online-store";
vi.mock("../locale", () => ({ useBn: () => false }));
const health: StoreReadiness = {
  ready: true,
  checkedAt: "2026-12-13T00:00:00Z",
  published: 6,
  purchasable: 5,
  soldOut: 1,
  issues: [
    { id: 22, name: "Sample", reason: "Sold out", href: "/account/online-store/3/products#product-22" },
  ],
  checks: [{ key: "design", status: "pass", message: "Save design", href: "/customize" }],
  sample: { id: 1, name: "Test item", delivery: false, pickup: true },
  methods: [],
  zones: [],
};
function render(readiness: StoreReadiness, compact = false) {
  return renderToStaticMarkup(
    createElement(ReadinessPanel, {
      compact,
      store: { status: "published", readiness } as StorefrontDetail,
    }),
  );
}
it("shows published, purchasable and sold out counts with an isolated test and product link", () => {
  const html = render(health);
  for (const label of [
    "6 published",
    "5 purchasable",
    "1 sold out",
    "products#product-22",
    "Simulation only",
    "Cash at pickup",
    "Passed",
  ])
    expect(html).toContain(label);
});
it("shows the affected option without labelling a live merchant offline", () => {
  const html = render(
    {
      ...health,
      ready: false,
      sample: null,
      checks: [{ key: "payment", status: "blocker", message: "Enable payment", href: "/settings" }],
    },
    true,
  );
  for (const label of ["Your site remains live", "Blocked", "Enable payment", "/settings"])
    expect(html).toContain(label);
  expect(html).not.toContain("Run test");
});
