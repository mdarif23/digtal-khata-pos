import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { SaleReceiptData } from "../../../types/receipt.types";
import { ReceiptPrintDialog } from "../ReceiptPrintDialog";
import { usesReceiptPrinter } from "@/features/hardware/public/printing";

vi.mock("@/features/hardware/public/printing", () => ({ usesReceiptPrinter: vi.fn(() => false) }));
vi.mock("@/features/hardware/public/receipt-paper", () => ({ ReceiptPaperControl: () => null, useReceiptPaused: () => false }));

vi.mock("../../../hooks/usePrintReceipt.js", () => ({
  usePrintReceipt: () => ({}),
  resolveReceiptConfig: () => ({ paperWidth: "80mm", print: {} }),
  resolveBranding: () => ({}),
  resolveInvoiceConfig: () => ({}),
}));
vi.mock("@/features/receipt-settings/public/receipt.js", () => ({ renderReceiptHtml: () => ({ html: "Receipt" }) }));
vi.mock("@/features/receipt-settings/public/invoice.js", () => ({ renderInvoiceHtml: () => ({ html: "Invoice" }) }));
vi.mock("@/features/hardware/public/terminals.js", () => ({ useTerminals: () => ({ data: [] }) }));
vi.mock("@/features/hardware/public/drawer.js", () => ({ getPreferredTerminalId: () => null }));
vi.mock("@/hardware/deviceManager.js", () => {
  const hardware = { mode: "usb", connected: false, usbSupported: true, refresh: vi.fn() };
  return { activeDrawerConsent: () => null, useHardwareStore: (select: (state: typeof hardware) => unknown) => select(hardware) };
});

afterEach(() => {
  cleanup();
  vi.mocked(usesReceiptPrinter).mockReturnValue(false);
});

it("distinguishes the fixed Windows receipt route from browser preview widths", () => {
  vi.mocked(usesReceiptPrinter).mockReturnValue(true);
  const receipt = { saleId: 7, invoiceNumber: "INV-7", finalTotal: 15 } as SaleReceiptData;
  render(<ReceiptPrintDialog open receipt={receipt} onOpenChange={vi.fn()} />);
  expect(screen.getByText(/Windows bridge uses 80 mm/)).toBeInTheDocument();
  expect(screen.queryByText(/Prints via the browser dialog/)).toBeNull();
});

it("keeps USB controls on a wrapping row separate from the selected receipt paper width", async () => {
  const user = userEvent.setup();
  const receipt = { invoiceNumber: "INV-1", finalTotal: 15 } as SaleReceiptData;
  render(<ReceiptPrintDialog open receipt={receipt} onOpenChange={vi.fn()} />);
  expect(screen.getByRole("dialog")).toHaveClass("sm:max-w-2xl", "overflow-y-auto");
  const connect = screen.getByRole("button", { name: "Connect printer" });
  expect(connect.parentElement).toHaveClass("flex-wrap");
  expect(screen.getByLabelText("Receipt printer")).toHaveValue("usb");
  expect(await screen.findByTitle("Receipt preview")).toHaveStyle({ width: "80mm" });
  await user.click(screen.getByRole("button", { name: "58mm" }));
  expect(screen.getByTitle("Receipt preview")).toHaveStyle({ width: "58mm" });
  expect(connect).toBeEnabled();
});
