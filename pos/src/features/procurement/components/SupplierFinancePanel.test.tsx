import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { getSupplierFinances, updateCreditLimit } from "../api/supplierRisk.api";
import { SupplierFinancePanel } from "./SupplierFinancePanel";

vi.mock("../api/supplierRisk.api", () => ({ getSupplierFinances: vi.fn(), updateCreditLimit: vi.fn() }));

describe("Supplier finances", () => {
  it("shows confirmed aging and unaged balances separately and saves a credit limit with evidence", async () => {
    vi.mocked(getSupplierFinances).mockResolvedValue({
      today: "2026-12-10", currency: "BDT", balances: [], advances: [], attributedGeneralLedger: null, orders: [],
      paymentTiming: { averageDays: 12, count: 1 }, terms: { paymentTermDays: 30, advancePaymentPercent: 10 },
      aging: [{ bucket: "late_30", amount: 45000, count: 1 }, { bucket: "multiple_invoices", amount: 10000, count: 1 }],
      credit: { currency: "BDT", limitCurrency: "BDT", limit: 60000, exposure: 45000, uncertain: 0,
        pendingOrders: 10000, otherCurrencyOrders: 0, available: 15000, utilization: 75, aboveLimit: 0 },
    });
    vi.mocked(updateCreditLimit).mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
      <SupplierFinancePanel supplierId={8} />
    </QueryClientProvider></MemoryRouter>);
    await user.click(screen.getByText("Supplier finances"));
    expect(await screen.findByText(/1–30 days overdue/)).toBeInTheDocument();
    expect(screen.getByText(/Multiple invoices without individual allocations/)).toBeInTheDocument();
    expect(screen.getByText(/Utilization 75%/)).toBeInTheDocument();
    expect(screen.getByText(/Average of 12 days from order date/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit credit limit" }));
    const limit = screen.getByLabelText(/Credit limit/);
    await user.clear(limit);
    await user.type(limit, "80000");
    await user.type(screen.getByLabelText("Reason"), "Approved supplier terms");
    await user.click(screen.getByRole("button", { name: "Save credit limit" }));
    expect(updateCreditLimit).toHaveBeenCalledWith(8, 80000, "Approved supplier terms");
  });
});
