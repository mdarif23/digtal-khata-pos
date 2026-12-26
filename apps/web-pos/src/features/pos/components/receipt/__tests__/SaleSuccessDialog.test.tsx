import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import type { SaleReceiptData } from "../../../types/receipt.types.js";
import { SaleSuccessDialog } from "../SaleSuccessDialog.js";
import { printWarrantyCertificate } from "@/features/warranty/public/certificate.js";
import { sendPrintJob, usesReceiptPrinter } from "@/features/hardware/public/printing";
import { useReceiptPaused } from "@/features/hardware/public/receipt-paper";
import { dispatchReceipt } from "@/hardware/receiptQueue";

vi.mock("@/features/hardware/public/receipt-paper", () => ({
  useReceiptPaused: vi.fn(() => false),
  ReceiptPaperControl: () => <button>Paper controls</button>,
}));
vi.mock("@/hardware/receiptQueue", async importOriginal => {
  const actual = await importOriginal<typeof import("@/hardware/receiptQueue")>();
  return { ...actual, dispatchReceipt: vi.fn(actual.dispatchReceipt) };
});
vi.mock("@/features/hardware/public/printing", () => ({
  sendPrintJob: vi.fn(), usesReceiptPrinter: vi.fn(() => false),
}));
vi.mock("../../../receiptBitmap", () => ({ receiptBitmap: async () => "AA==" }));

// P0 fix #6: the sale success dialog offers a manual e-receipt send through
// the comms module. The action is gated by comms.manage (the permission the
// endpoint requires) and a customer phone; failures are retryable and a
// sent outcome disables further sends.

vi.mock("../../../../../api/axios.js", () => ({
  default: { get: vi.fn(), post: vi.fn() },
}));

import axios from "../../../../../api/axios.js";

const mockedPost = vi.mocked(axios.post);

vi.mock("@/features/warranty/public/certificate.js", () => ({
  printWarrantyCertificate: vi.fn(),
}));

const receipt: SaleReceiptData = {
  saleId: 42,
  invoiceNumber: "INV-2026-000042",
  saleDate: new Date(),
  createdAt: new Date(),
  customer: { id: 7, name: "Test Customer", phone: "01712345678", address: null },
  items: [
    {
      id: 1,
      variantId: 11,
      productName: "Rice 5kg",
      variantName: null,
      sku: null,
      barcode: null,
      quantity: 1,
      unitPrice: 500,
      discount: 0,
      lineTotal: 500,
      taxAmount: 0,
      taxDetail: [],
      serialNumbers: [],
    },
  ],
  subtotal: 500,
  discount: 0,
  vat: 0,
  finalTotal: 500,
  dueAmount: 0,
  paidAmount: 500,
  change: 0,
  paymentStatus: "paid",
  payments: [],
};

function loginAs(permissions: string[]) {
  useSessionStore.getState().setSession({
    user: { id: 1, fullName: "Manager", email: "m@example.test" },
    businessId: 1,
    businessMode: null,
    roleSlug: "manager",
    roleName: "Manager",
    roles: [],
    permissions,
  });
}

function renderDialog(data = receipt) {
  return render(
    <SaleSuccessDialog
      receipt={data}
      open
      onOpenChange={() => {}}
      onNewSale={() => {}}
    />,
  );
}

it("keeps printer and drawer warnings accessible without blocking the next sale", async () => {
  loginAs([]);
  const message = "Out of paper. Reload the roll and close the cover. Check the queue and last receipt before making a copy.";
  vi.mocked(sendPrintJob).mockRejectedValueOnce(new Error(message));
  vi.mocked(usesReceiptPrinter).mockReturnValue(true);
  try {
    const data = { ...receipt, saleId: 81, documentSettings: { sales_receipt: { print: { autoPrintOnSale: true } } } };
    const props = { open: true, onOpenChange: vi.fn(), onNewSale: vi.fn() };
    const view = render(<SaleSuccessDialog {...props} receipt={data} drawerWarning="Drawer blocked" />);
    expect((await screen.findByText(message)).closest('[role="alert"]')).toHaveTextContent("Do not take payment again");
    expect(screen.getByText("Drawer blocked")).toHaveAttribute("role", "alert");
    expect(screen.getByRole("dialog")).toHaveClass("overflow-y-auto");
    expect(screen.getByRole("button", { name: "Paper controls" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /new sale/i })).toBeEnabled();
    expect(sendPrintJob).toHaveBeenCalledTimes(1);
    view.rerender(<SaleSuccessDialog {...props} receipt={receipt} />);
    expect(screen.queryByText(message)).toBeNull();
  } finally {
    vi.mocked(usesReceiptPrinter).mockReturnValue(false);
  }
});

it("announces Windows acceptance as queued and tells the cashier to verify the receipt", async () => {
  loginAs([]);
  vi.mocked(usesReceiptPrinter).mockReturnValue(true);
  try {
    renderDialog({ ...receipt, saleId: 82 });
    await userEvent.click(screen.getByRole("button", { name: /print receipt/i }));
    const status = (await screen.findByText("Windows queued receipt INV-2026-000042")).closest('[role="status"]');
    expect(status).toHaveAttribute("aria-atomic", "true");
    expect(status).toHaveTextContent("Check the printout and Windows queue before making a copy.");
    expect(status).toHaveTextContent("Do not take payment again.");
  } finally {
    vi.mocked(usesReceiptPrinter).mockReturnValue(false);
  }
});

it("never queues a paused sale on resume and permits one explicit copy", async () => {
  vi.clearAllMocks();
  loginAs([]);
  vi.mocked(usesReceiptPrinter).mockReturnValue(true);
  vi.mocked(useReceiptPaused).mockReturnValue(true);
  try {
    const data = { ...receipt, saleId: 83, documentSettings: { sales_receipt: { print: { autoPrintOnSale: true } } } };
    const props = { open: true, onOpenChange: vi.fn(), onNewSale: vi.fn() };
    const view = render(<SaleSuccessDialog {...props} receipt={data} />);
    const button = screen.getByRole("button", { name: /print receipt/i });
    expect(button).toBeDisabled();
    expect(screen.getByRole("button", { name: /new sale/i })).toBeEnabled();
    expect(dispatchReceipt).not.toHaveBeenCalled();

    vi.mocked(useReceiptPaused).mockReturnValue(false);
    view.rerender(<SaleSuccessDialog {...props} receipt={{ ...data }} />);
    expect(button).toBeEnabled();
    expect(dispatchReceipt).not.toHaveBeenCalled();
    expect(sendPrintJob).not.toHaveBeenCalled();

    await userEvent.click(button);
    expect(await screen.findByText("Windows queued receipt COPY INV-2026-000042")).toBeInTheDocument();
    expect(sendPrintJob).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendPrintJob).mock.calls[0]?.[0]).toMatchObject({ saleId: 83, automatic: false });
  } finally {
    vi.mocked(useReceiptPaused).mockReturnValue(false);
    vi.mocked(usesReceiptPrinter).mockReturnValue(false);
  }
});

it("passes the issued warranty terms from the receipt to certificate printing", async () => {
  loginAs([]);
  renderDialog({ ...receipt, items: [{ ...receipt.items[0]!, warranty: {
    warrantyNumber: "WRN-1", provider: "seller", warrantyType: "comprehensive",
    duration: 12, durationUnit: "months", startDate: "2026-12-24", validUntil: "2027-12-24",
    terms: "Use original parts",
  } }] });
  await userEvent.click(screen.getByRole("button", { name: /print warranty certificate/i }));
  expect(vi.mocked(printWarrantyCertificate).mock.calls[0]?.[0].warranty.warranty.terms).toBe("Use original parts");
});

describe("SaleSuccessDialog — Send Receipt (P0 fix #6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hides the send action without comms.manage or without a customer phone", () => {
    loginAs(["pos.view", "pos.create_sale"]);
    renderDialog();
    expect(screen.queryByRole("button", { name: "Send Receipt" })).toBeNull();

    loginAs(["comms.manage"]);
    render(
      <SaleSuccessDialog
        receipt={{ ...receipt, customer: { id: 7, name: "Walk-in", phone: null, address: null } }}
        open
        onOpenChange={() => {}}
        onNewSale={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "Send Receipt" })).toBeNull();
  });

  it("sends the receipt over the chosen channel and locks after success", async () => {
    loginAs(["comms.manage"]);
    mockedPost.mockResolvedValueOnce({
      data: { success: true, data: { status: "sent", messageId: 9 } },
    });
    const user = userEvent.setup();
    renderDialog();

    await user.click(screen.getByRole("button", { name: "Send Receipt" }));
    expect(await screen.findByText(/To:/)).toBeInTheDocument();

    // WhatsApp instead of the SMS default.
    await user.click(screen.getByRole("button", { name: "WhatsApp" }));
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(screen.getByText("Sent.")).toBeInTheDocument(),
    );
    expect(mockedPost).toHaveBeenCalledWith(
      "/comms/send",
      expect.objectContaining({
        channel: "whatsapp",
        customerId: 7,
        recipient: "01712345678",
        templateKey: "sale_receipt",
        messageClass: "transactional",
        entityType: "sale",
        entityId: 42,
      }),
    );
    // A sent receipt must not be re-sendable (backend dedupe is the safety
    // net; the button reflects it).
    expect(screen.getByRole("button", { name: "Sent" })).toBeDisabled();
  });

  it("keeps retry available after a failed delivery", async () => {
    loginAs(["comms.manage"]);
    mockedPost.mockResolvedValueOnce({
      data: {
        success: true,
        data: { status: "failed", reason: "delivery_failed", messageId: 10 },
      },
    });
    const user = userEvent.setup();
    renderDialog();

    await user.click(screen.getByRole("button", { name: "Send Receipt" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(screen.getByText(/Delivery failed/)).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });
});
