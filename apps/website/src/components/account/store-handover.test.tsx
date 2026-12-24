import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { StorefrontDetail } from "@/lib/api/online-store";
import { ShiftReview } from "./store-dashboard";

const language = vi.hoisted(() => ({ bn: false }));
vi.mock("../locale", () => ({ useBn: () => language.bn }));
vi.mock("./store-shell", () => ({ useStoreWorkspace: vi.fn() }));

function view(orders: boolean, bn = false, missing = false) {
  language.bn = bn;
  const store = {
    id: 21, businessId: 7, access: { orders },
    operations: missing ? undefined : { alerts: ["checkout"], money: 3, courier: 1, overdue: 0, dispatch: 1, payouts: 2, notices: 0 },
  } as unknown as StorefrontDetail;
  return renderToStaticMarkup(createElement(ShiftReview, { store }));
}
it("opens on money exceptions and scopes each active queue to this store", () => {
  const html = view(true);
  expect(html).toContain('open=""');
  expect(html).toContain("Areas to review 5");
  for (const queue of ["failed", "cod", "dispatch"]) expect(html).toContain("storefrontId=21&amp;queue=" + queue);
  expect(html).not.toContain("queue=confirmation");
  expect(html).toContain("Run a checkout test");
  expect(html).toContain("tracking status before booking again");
});
it("localizes the handover and omits order links without access", () => {
  const html = view(false, true);
  expect(html).toContain("শিফট হস্তান্তর");
  expect(html).toContain("কুরিয়ার");
  expect(html).not.toContain("href=");
});
it("does not invent a clean shift when operations are unavailable", () => {
  expect(view(true, false, true)).toBe("");
});
