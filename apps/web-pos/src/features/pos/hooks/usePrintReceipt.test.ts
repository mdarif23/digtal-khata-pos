import { renderHook } from "@testing-library/react";
import i18next from "i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "@/components/ui/toast";
import { sendPrintJob } from "@/features/hardware/public/printing";
import type { SaleReceiptData } from "../types/receipt.types";
import { usePrintReceipt } from "./usePrintReceipt";

vi.mock("@/features/hardware/public/printing", () => ({
  usesReceiptPrinter: () => true,
  sendPrintJob: vi.fn(),
}));
vi.mock("@/components/ui/toast", () => ({ toast: { add: vi.fn() } }));
vi.mock("@/auth/terminalBinding", () => ({ currentTerminalId: () => 3 }));

const receipt: SaleReceiptData = {
  saleId: 64, invoiceNumber: "INV-64", saleDate: "2026-12-26T06:00Z", createdAt: null, customer: null,
  items: [{ id: 1, variantId: 1, productName: "চাল", variantName: null, sku: null, barcode: null,
    quantity: 1, unitPrice: 20, discount: 0, lineTotal: 20, taxAmount: 0, taxDetail: [] }],
  subtotal: 20, discount: 0, vat: 0, finalTotal: 20, dueAmount: 0, paidAmount: 20, change: 0,
  payments: [], paymentStatus: "paid",
};
const fillText = vi.fn();
beforeEach(() => {
  Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillText, fillRect: vi.fn(),
    measureText: (text: string) => ({ width: text.length * 10 }),
    getImageData: (_x: number, _y: number, width: number, height: number) =>
      ({ data: new Uint8ClampedArray(width * height * 4) }),
  } as unknown as CanvasRenderingContext2D);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await i18next.changeLanguage("en");
  Reflect.deleteProperty(document, "fonts");
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("keeps Windows receipt failures on the original sale and allows only an explicit copy after paper out", async () => {
  const print = vi.fn().mockRejectedValueOnce(new Error("IPC error PAPER_OUT")).mockResolvedValue(undefined);
  vi.stubGlobal("ezposDesktop", { terminalId: 4, print });
  const hook = renderHook(usePrintReceipt);
  const onBridgeNotice = vi.fn().mockReturnValue(true);
  const options = { isAutoPrint: true, onBridgeNotice };
  const first = hook.result.current.printReceipt(receipt, options);
  expect(await hook.result.current.printReceipt(receipt, { reprint: true })).toBe(false);
  expect(await first).toBe(false);
  expect(await hook.result.current.printReceipt(receipt, options)).toBe(false);
  expect(print.mock.calls).toEqual([[64, false]]);
  expect(onBridgeNotice).toHaveBeenCalledWith(expect.objectContaining({
    saleId: 64, type: "warning", title: expect.stringContaining("INV-64"), description: expect.stringContaining("out of paper"),
  }));
  expect(await hook.result.current.printReceipt(receipt, { reprint: true, onBridgeNotice })).toBe(true);
  expect(print.mock.calls).toEqual([[64, false], [64, true]]);
  expect(onBridgeNotice).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Windows queued receipt COPY INV-64" }));
  expect(sendPrintJob).not.toHaveBeenCalled();
  expect(toast.add).not.toHaveBeenCalled();
});

it("does not race an automatic print, retry lost output, or use a fallback printer", async () => {
  vi.mocked(sendPrintJob).mockRejectedValueOnce(new Error("Outcome uncertain"));
  const success = renderHook(usePrintReceipt);
  const preview = renderHook(usePrintReceipt);
  const first = success.result.current.printReceipt(receipt, { isAutoPrint: true });
  expect(await preview.result.current.printReceipt(receipt, { reprint: true })).toBe(false);
  expect(await first).toBe(false);
  expect(await success.result.current.printReceipt(receipt, { isAutoPrint: true })).toBe(false);
  expect(sendPrintJob).toHaveBeenCalledTimes(1);
  expect(toast.add).toHaveBeenCalledWith(expect.objectContaining({
    title: "Check receipt INV-64. Do not take payment again.",
    description: "Outcome uncertain", priority: "high", type: "warning",
  }));
  expect(document.querySelector("iframe")).toBeNull();
  expect(await preview.result.current.printReceipt(receipt, { reprint: true })).toBe(true);
  expect(sendPrintJob).toHaveBeenLastCalledWith(expect.objectContaining({ saleId: 64, automatic: false }), 3);
  expect(fillText.mock.calls.map(call => call[0])).toContain("COPY INV-64");
  expect(toast.add).toHaveBeenLastCalledWith(expect.objectContaining({
    title: "Windows queued receipt COPY INV-64",
    description: "Check the printout and Windows queue before making a copy. Do not take payment again.",
    type: "info", priority: "low",
  }));
});

it("shows Bangla guidance for a missing acknowledgement and verification after queue acceptance", async () => {
  await i18next.changeLanguage("bn");
  const hook = renderHook(usePrintReceipt);
  const onBridgeNotice = vi.fn();
  vi.mocked(sendPrintJob).mockRejectedValueOnce(undefined);
  expect(await hook.result.current.printReceipt(receipt, { onBridgeNotice })).toBe(false);
  expect(onBridgeNotice).toHaveBeenCalledWith(expect.objectContaining({
    saleId: receipt.saleId, type: "warning",
    title: "রিসিট INV-64 যাচাই করুন। আবার টাকা নেবেন না।",
    description: expect.stringContaining("রিসিটটি পরে প্রিন্ট হতে পারে"),
  }));
  expect(await hook.result.current.printReceipt(receipt, { reprint: true, onBridgeNotice })).toBe(true);
  expect(onBridgeNotice).toHaveBeenLastCalledWith(expect.objectContaining({
    type: "info", title: expect.stringContaining("উইন্ডোজের প্রিন্ট তালিকায়"),
    description: expect.stringContaining("আবার টাকা নেবেন না"),
  }));
});

it("wraps Bangla graphemes without splitting the vowel sign and fits the bridge byte limit", async () => {
  const hook = renderHook(usePrintReceipt);
  const item = { ...receipt.items[0]!, productName: "x".repeat(53) + "চাল" };
  expect(await hook.result.current.printReceipt({ ...receipt, items: [item] })).toBe(true);
  expect(fillText.mock.calls.map(call => call[0])).toContain("চাল");
  const bitmap = vi.mocked(sendPrintJob).mock.calls[0]![0].bitmap;
  expect(bitmap.length).toBeLessThanOrEqual(96000);
  expect(atob(bitmap).length % 72).toBe(0);
});

it("rejects an oversized basket before dispatch and explains how to recover", async () => {
  const hook = renderHook(usePrintReceipt);
  const items = Array.from({ length: 10 }, () => receipt.items[0]!);
  expect(await hook.result.current.printReceipt({ ...receipt, items })).toBe(false);
  expect(sendPrintJob).not.toHaveBeenCalled();
  expect(document.querySelector("iframe")).toBeNull();
  expect(toast.add).toHaveBeenCalledWith(expect.objectContaining({
    title: expect.stringContaining("Nothing was sent"), description: expect.stringContaining("browser"),
  }));
});
