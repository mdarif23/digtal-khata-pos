import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Routes, Route, useNavigate } from "react-router";
import { it, expect, vi, beforeEach } from "vitest";
import { OnlineOrdersPage } from "./OnlineOrdersPage";

const calls = vi.hoisted(() => vi.fn());
vi.mock("@/auth/sessionStore", () => ({
  useSessionStore: (select: (s: unknown) => unknown) => select({ businessId: 6, locations: [] }),
}));
vi.mock("@/hooks/usePermissions", () => ({ usePermissions: () => ({ hasPermission: () => false }) }));
vi.mock("../hooks/useOnlineOrders", () => ({
  useOrdersSummary: () => ({}),
  useOnlineOrders: (filters: unknown) => {
    calls(filters);
    return { data: { orders: [], total: 40 } };
  },
}));
vi.mock("../components/OnlineOrdersTable", () => ({
  OnlineOrdersTable: ({ onOpenOrder }: { onOpenOrder: (n: number) => void }) => (
    <button onClick={() => onOpenOrder(22)}>Inspect</button>
  ),
}));
vi.mock("../components/StoreOperations", () => ({ StoreExceptions: () => null }));
vi.mock("../components/StorefrontFilter", () => ({ StorefrontFilter: () => null }));
function Detail() {
  const navigate = useNavigate();
  return <button onClick={() => void navigate(-1)}>Back to list</button>;
}
function show(query: string) {
  render(
    <MemoryRouter initialEntries={["/online-orders?" + query]}>
      <Routes>
        <Route path="/online-orders" element={<OnlineOrdersPage />} />
        <Route path="/online-orders/:id" element={<Detail />} />
      </Routes>
    </MemoryRouter>,
  );
}
beforeEach(() => calls.mockClear());
it.each([
  "business=7&storefrontId=10",
  "business=6&storefrontId=x",
  "queue=confirmation",
  "storefrontId=12&queue=other",
])("blocks invalid or mismatched handoff %s", (q) => {
  show(q);
  expect(screen.getByRole("alert")).toBeVisible();
  expect(calls).not.toHaveBeenCalled();
});
it("keeps the business, storefront, queue, search and page on return", async () => {
  const user = userEvent.setup();
  show("business=6&storefrontId=10&queue=confirmation");
  expect(calls).toHaveBeenLastCalledWith(
    expect.objectContaining({ storefrontId: 10, queue: "confirmation", channel: "custom_storefront" }),
  );
  await user.type(screen.getByRole("searchbox"), "INV");
  await user.click(screen.getByText("Next"));
  await user.click(screen.getByText("Inspect"));
  await user.click(screen.getByText("Back to list"));
  expect(screen.getByRole("searchbox")).toHaveValue("INV");
  expect(calls).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 2, storefrontId: 10, queue: "confirmation", search: "INV" }),
  );
  await user.click(screen.getByText("Clear queue"));
  expect(calls.mock.lastCall?.[0]).not.toHaveProperty("queue");
  expect(calls.mock.lastCall?.[0]).toHaveProperty("storefrontId", 10);
});
