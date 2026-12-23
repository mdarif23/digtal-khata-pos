import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import "@/i18n/index.js";
import { ReceiptSummary } from "./ReceiptSummary.js";

const sale = { invoiceNumber: "R-214", finalTotal: 51.25, paidAmount: 60, change: 8.75, dueAmount: 0 };

it("shows the original invoice and cash change without a due or delivery line", () => {
  const onCopy = vi.fn();
  render(<ReceiptSummary receipt={sale} copied={false} onCopy={onCopy} />);
  fireEvent.click(screen.getByRole("button", { name: sale.invoiceNumber }));
  expect(onCopy).toHaveBeenCalledTimes(1);
  expect(screen.getAllByText(/^৳/).map(node => node.textContent)).toEqual(["৳51.25", "৳60.00", "৳8.75"]);
});

it("keeps a zero delivery fee visible and shows only the unpaid balance for a due sale", () => {
  const receipt = { ...sale, paidAmount: 40, deliveryFee: 0, change: 0, dueAmount: 11.25 };
  render(<ReceiptSummary receipt={receipt} copied onCopy={vi.fn()} />);
  expect(screen.getAllByText(/^৳/).map(node => node.textContent)).toEqual(["৳51.25", "৳0.00", "৳40.00", "৳11.25"]);
});
