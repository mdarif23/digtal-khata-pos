import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import { server } from "@/test/msw/server";
import type { OrderDetail } from "../types/onlineOrders.types";
import { SteadfastReturnDialog } from "./SteadfastReturnDialog";

vi.mock("@/features/pos/public/stock-refresh", () => ({ refreshStockAfterTransaction: vi.fn(async () => undefined) }));

it("records only the inspected units using the refund workflow and a retry key", async () => {
  const businessId = useSessionStore.getState().businessId;
  useSessionStore.setState({ businessId: 12 });
  const order = {
    id: 18,
    items: [
      { id: 10, productName: "Shirt", quantity: 3, returnedQuantity: 1 },
      { id: 11, productName: "Cap", quantity: 1, returnedQuantity: 0 },
    ],
  } as OrderDetail;
  const received = vi.fn();
  const close = vi.fn();
  server.use(http.post("*/api/businesses/12/orders/18/couriers/steadfast/return", async ({ request }) => {
    received(await request.json());
    return HttpResponse.json({ data: { refundTotal: 100, receivableReduction: 75, payoutAmount: 25 } });
  }));
  const client = new QueryClient();
  try {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={client}>
        <SteadfastReturnDialog order={order} onClose={close} />
      </QueryClientProvider>,
    );
    const submit = screen.getByRole("button", { name: "Record return" });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText("Shirt (2 available)"), "1");
    await user.selectOptions(screen.getByLabelText("Stock disposition"), "restock");
    await user.selectOptions(screen.getByLabelText("Remaining refund method"), "store_credit");
    await user.click(submit);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(received).toHaveBeenCalledWith(expect.objectContaining({
      requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/i),
      quantities: [{ saleItemId: 10, quantity: 1 }],
      disposition: "restock",
      refundMethod: "store_credit",
    }));
  } finally {
    client.clear();
    useSessionStore.setState({ businessId });
  }
});

it("uses the shared sale reversal endpoint for hosted returns", async () => {
  const businessId = useSessionStore.getState().businessId;
  useSessionStore.setState({ businessId: 12 });
  const order = {
    id: 18,
    deliveryFee: 60,
    items: [
      { id: 10, productName: "Shirt", quantity: 3, returnedQuantity: 1 },
      { id: 11, productName: "Cap", quantity: 1, returnedQuantity: 0 },
    ],
  } as OrderDetail;
  const received = vi.fn();
  const close = vi.fn();
  server.use(http.post("*/api/sold_products/refunds_all/18", async ({ request }) => {
    received(await request.json());
    return HttpResponse.json({ refundTotal: 100, receivableReduction: 75, payoutAmount: 25 });
  }));
  const client = new QueryClient();
  try {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={client}>
        <SteadfastReturnDialog hosted order={order} onClose={close} />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/proportional share of delivery/)).toBeVisible();
    const submit = screen.getByRole("button", { name: "Record return" });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText("Shirt (2 available)"), "1");
    await user.selectOptions(screen.getByLabelText("Stock disposition"), "restock");
    await user.selectOptions(screen.getByLabelText("Remaining refund method"), "store_credit");
    await user.click(submit);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(received).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: expect.stringMatching(/^[a-f0-9-]{36}$/i),
      quantities: [{ saleItemId: 10, quantity: 1 }],
      disposition: "restock",
      refundMethod: "store_credit",
    }));
  } finally {
    client.clear();
    useSessionStore.setState({ businessId });
  }
});
