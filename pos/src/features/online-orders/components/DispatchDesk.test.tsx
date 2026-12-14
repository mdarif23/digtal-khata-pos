import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { DispatchDesk } from "./DispatchDesk";
import type { OnlineOrderRow } from "../types/onlineOrders.types";
const book = vi.hoisted(() => vi.fn());
vi.mock("../api/onlineOrders.api", () => ({
  bookSteadfastOrderApi: book,
  reviewStatements: async () => ({
    outcomes: [],
    parcels: [
      { invoice: "A", state: "duplicate" },
      { invoice: "B", state: "disputed" },
    ],
    totals: [{ outstanding: 7000 }],
  }),
}));
const orders = [1, 2, 3].map((id) => ({
  id,
  invoiceNumber: "INV-" + id,
  fulfillmentStatus: id === 3 ? "shipped" : "ready_to_ship",
})) as OnlineOrderRow[];
it("retries only failed bookings, excluding already shipped orders", async () => {
  const user = userEvent.setup();
  book.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error()).mockResolvedValueOnce(null);
  render(
    <MemoryRouter>
      <DispatchDesk orders={orders} ship finance={false} refresh={() => {}} />
    </MemoryRouter>,
  );
  await user.click(screen.getByText("Dispatch and courier statements"));
  expect(screen.queryByText("Review statements")).toBeNull();
  expect(screen.queryByText("INV-3")).toBeNull();
  for (const id of [1, 2]) await user.click(screen.getByLabelText("INV-" + id));
  await user.click(screen.getByText("Book 2 selected"));
  await user.click(await screen.findByText("Book 1 selected"));
  await waitFor(() => expect(book.mock.calls).toEqual([[1], [2], [2]]));
});
it("filters evidence independently from matched totals", async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <DispatchDesk orders={orders} ship={false} finance refresh={() => {}} />
    </MemoryRouter>,
  );
  await user.click(screen.getByText("Dispatch and courier statements"));
  await user.click(screen.getByText("Review statements"));
  await user.selectOptions(await screen.findByLabelText("Parcel queue"), "disputed");
  expect(screen.getByText("7000")).toBeVisible();
  expect(screen.getByText("B")).toBeVisible();
  expect(screen.queryByText("A")).toBeNull();
});
