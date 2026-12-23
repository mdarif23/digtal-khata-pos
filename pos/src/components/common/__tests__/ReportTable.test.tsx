import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { formatCurrency, formatDate } from "@/lib/format";
import { ReportTable, type ReportColumn } from "../ReportTable";

const invoice = { amount: 1234.5, date: new Date(2026, 10, 14, 12) };
const columns: ReportColumn<typeof invoice>[] = [
  { key: "date", header: "Date", render: row => formatDate(row.date, "en") },
  { key: "amount", header: "Amount", sortable: true, render: row => formatCurrency(row.amount) },
];
const props = { columns, data: [invoice], keyExtractor: () => "invoice-1" };

it("renders formatted values, delegates sortable headers and bounds the last page", () => {
  const onSort = vi.fn();
  const onPageChange = vi.fn();
  render(<ReportTable {...props} onSort={onSort} onPageChange={onPageChange} page={3} limit={10} total={21} />);
  expect(screen.getByText("৳1,234.50")).toBeInTheDocument();
  expect(screen.getByText("14 Nov 2026")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Date"));
  expect(onSort).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Amount"));
  expect(onSort).toHaveBeenCalledWith("amount");
  expect(screen.getByText("Showing 21–21 of 21 records")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  expect(onPageChange).toHaveBeenCalledWith(2);
});

it("hides stale values during loading and errors and distinguishes empty results", () => {
  const { rerender } = render(<ReportTable {...props} loading />);
  expect(screen.queryByText("৳1,234.50")).not.toBeInTheDocument();
  expect(screen.getByText("Loading report data…")).toBeInTheDocument();
  rerender(<ReportTable {...props} error="Unable to refresh" />);
  expect(screen.queryByText("৳1,234.50")).not.toBeInTheDocument();
  expect(screen.getByText("Unable to refresh")).toBeInTheDocument();
  rerender(<ReportTable {...props} data={[]} emptyMessage="No matching invoices" />);
  expect(screen.getByText("No matching invoices")).toBeInTheDocument();
});
