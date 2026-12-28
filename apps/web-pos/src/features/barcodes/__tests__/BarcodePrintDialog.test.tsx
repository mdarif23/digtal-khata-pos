import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import api from "@/api/axios";
import { toast } from "@/components/ui/toast";
import { LabelPreflightError, sendPrintJob } from "@/features/hardware/public/printing";
import { BarcodePrintDialog } from "../components/BarcodePrintDialog";
import { LABEL_SIZES } from "../labelTemplates";
import { labelBitmap } from "../labelBitmap";

vi.mock("@/api/axios", () => ({ default: { post: vi.fn() } }));
vi.mock("@/components/ui/toast", () => ({ toast: { add: vi.fn() } }));
vi.mock("@/components/common/PermissionGuard", () => ({ PermissionButton: "button" }));
vi.mock("@/features/hardware/public/printing", () => ({ LabelPreflightError: class extends Error {}, usesLabelPrinter: () => true, sendPrintJob: vi.fn() }));
vi.mock("@/auth/terminalBinding", () => ({ currentTerminalId: () => 3 }));
vi.mock("../labelBitmap", () => ({ labelBitmap: vi.fn() }));

const size = LABEL_SIZES.find(s => s.id === "50x38")!;
const items = [1, 2, 3].map(id => ({
  variantId: id, productId: id, productName: "Lab", variantLabel: null, sku: "Lab-" + id,
  sellingPrice: 10, barcode: "5038123" + id, barcodeFormat: "code128",
}));
const onPrinted = vi.fn();
const onOpenChange = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(labelBitmap).mockImplementation(async item => item.barcode);
  render(<BarcodePrintDialog open items={items} size={size} copiesPerItem={2} config={size.defaults}
    shopName={null} logoDataUrl={null} onPrinted={onPrinted} onOpenChange={onOpenChange} />);
});

it("validates the entire label batch before sending a single print job", async () => {
  vi.mocked(labelBitmap).mockResolvedValueOnce("ok").mockRejectedValueOnce(new Error("invalid code"));
  fireEvent.click(screen.getByRole("button", { name: "Print labels" }));
  await waitFor(() => expect(toast.add).toHaveBeenCalledWith(expect.objectContaining({ title: "invalid code" })));
  expect(sendPrintJob).not.toHaveBeenCalled();
  expect(api.post).not.toHaveBeenCalled();
});

it("stops after an uncertain label and warns that queued jobs may print on reconnect", async () => {
  vi.mocked(sendPrintJob).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
  fireEvent.click(screen.getByRole("button", { name: "Print labels" }));
  await waitFor(() => expect(toast.add).toHaveBeenCalledWith(expect.objectContaining({
    title: "Windows acknowledged 1 of 3 label jobs. Queued labels may print when the printer reconnects. " +
      "Check the Windows queue and printed labels before retrying. offline",
  })));
  expect(sendPrintJob).toHaveBeenCalledTimes(2);
  expect(sendPrintJob).toHaveBeenLastCalledWith({ type: "print_label", copies: 2, bitmap: "50381232" }, 3);
  expect(api.post).not.toHaveBeenCalled();
  expect(onPrinted).not.toHaveBeenCalled();
});

it.each([0, 1])("keeps a blocked label visible after %i accepted jobs and stops the batch", async completed => {
  if (completed) vi.mocked(sendPrintJob).mockResolvedValueOnce(undefined);
  vi.mocked(sendPrintJob).mockRejectedValueOnce(new LabelPreflightError("Label printer offline. This label was not sent."));
  const print = screen.getByRole("button", { name: "Print labels" });
  fireEvent.click(print);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Label printer offline");
  expect(alert.textContent?.includes("Windows accepted 1 of 3")).toBe(Boolean(completed));
  expect(print).toBeDisabled();
  expect(sendPrintJob).toHaveBeenCalledTimes(completed + 1);
  expect(api.post).not.toHaveBeenCalled();
});

it("warns about missing history without prompting a duplicate dispatch", async () => {
  vi.mocked(api.post).mockRejectedValueOnce(new Error("offline"));
  fireEvent.click(screen.getByRole("button", { name: "Print labels" }));
  await waitFor(() => expect(onPrinted).toHaveBeenCalledTimes(1));
  expect(sendPrintJob).toHaveBeenCalledTimes(3);
  expect(toast.add).toHaveBeenCalledWith(expect.objectContaining({
    type: "warning", title: expect.stringContaining("history was not saved"),
  }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
