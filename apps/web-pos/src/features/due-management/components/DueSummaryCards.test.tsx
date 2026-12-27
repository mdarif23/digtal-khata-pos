import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DueSummaryCards } from "./DueSummaryCards";

const { summary, trend } = vi.hoisted(() => ({ summary: vi.fn(), trend: vi.fn() }));
vi.mock("../api/dueManagement.api", () => ({
  getDueSummaryApi: summary,
  getDueTrendApi: trend,
}));

const totals = {
  customerOutstanding: 63.4, customerOverdue: 0, customersWithDue: 1,
  supplierOutstanding: 0, supplierOverdue: 0, suppliersWithPayable: 0,
  amountCollectedToday: 0, amountPaidToSuppliersToday: 0, overdueDays: 30,
};

it("distinguishes failed requests from zero balances and refreshes on returning to the tab", async () => {
  const client = new QueryClient({ defaultOptions: { queries: {
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false,
  } } });
  summary.mockRejectedValueOnce(new Error("Interrupted")).mockResolvedValueOnce(totals)
    .mockResolvedValue({ ...totals, customerOutstanding: 0, customersWithDue: 0, amountCollectedToday: 63.4 });
  trend.mockRejectedValueOnce(new Error("Interrupted")).mockResolvedValue({ points: [], days: 14 });
  const view = render(<QueryClientProvider client={client}><DueSummaryCards /></QueryClientProvider>);
  try {
    const retry = await screen.findByRole("button", { name: "Retry balances" });
    expect(screen.queryByText("Total customer dues")).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText(/1 customer with dues/)).toBeVisible();
    expect(screen.queryByText(/No payments recorded/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Retry trend" }));
    expect(await screen.findByText(/No payments recorded/)).toBeVisible();
    act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
    expect(await screen.findByText(/0 customers with dues/)).toBeVisible();
  } finally {
    view.unmount();
    focusManager.setFocused(undefined);
    client.clear();
  }
});
