import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { PurchasePaymentHistoryDialog } from "./PaymentHistoryDialogs";
import { formatBusinessDate } from "../lib/format";

vi.mock("../hooks/useDueManagement", () => ({
  usePurchasePayments: () => ({ data: {
    timezone: "Asia/Dhaka",
    purchaseOrderNumber: "PO-1",
    payments: [{ id: 1, amount: 150, method: "cash", paymentDate: "2026-12-23T18:00:00Z",
      externalReference: "TEST-PAY-001", notes: "Test only" }],
  } }),
}));

it("shows the supplier reference, note and business-local day in separate cells", () => {
  render(<PurchasePaymentHistoryDialog open purchaseId={1} onOpenChange={vi.fn()} />);
  expect(screen.getAllByRole("columnheader").map(cell => cell.textContent))
    .toEqual(["Date", "Method", "Reference", "Notes", "Amount"]);
  expect(screen.getAllByRole("cell").map(cell => cell.textContent))
    .toEqual(["24 Dec 2026", "cash", "TEST-PAY-001", "Test only", "৳150.00"]);
  expect(formatBusinessDate("2026-12-23T18:00:00Z", "America/New_York")).toBe("23 Dec 2026");
});
