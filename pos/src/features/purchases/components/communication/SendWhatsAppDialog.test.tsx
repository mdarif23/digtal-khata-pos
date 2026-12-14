import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SendWhatsAppDialog } from "./SendWhatsAppDialog";

vi.mock("../../purchaseComms.api", () => ({
  getWhatsAppDraftApi: vi.fn(),
  prepareWhatsAppApi: vi.fn(),
  markWhatsAppOpenedApi: vi.fn(),
  confirmWhatsAppSentApi: vi.fn(),
  savePoTemplateApi: vi.fn(),
  resetPoTemplateApi: vi.fn(),
}));
import {
  confirmWhatsAppSentApi,
  getWhatsAppDraftApi,
  markWhatsAppOpenedApi,
  prepareWhatsAppApi,
  resetPoTemplateApi,
  savePoTemplateApi,
} from "../../purchaseComms.api";

const mockedDraft = vi.mocked(getWhatsAppDraftApi);
const mockedPrepare = vi.mocked(prepareWhatsAppApi);
const mockedMarkOpened = vi.mocked(markWhatsAppOpenedApi);
const mockedConfirm = vi.mocked(confirmWhatsAppSentApi);
const mockedSaveTemplate = vi.mocked(savePoTemplateApi);
const mockedResetTemplate = vi.mocked(resetPoTemplateApi);

const draft = {
  canSend: true,
  reason: null,
  purchaseOrderNumber: "PO-2026-000011",
  supplierName: "Acme Traders",
  recipientPhone: "8801882000000",
  recipientSource: "whatsapp_number" as const,
  alternativePhone: "8801711000000",
  message: "Hello Acme Traders,\n\nPurchase Order: PO-2026-000011",
  itemCount: 2,
  totalAmount: 1080,
  expectedDeliveryDate: null,
  purchaseRevision: 1,
  usesCustomTemplate: false,
};

function renderDialog(open = true) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SendWhatsAppDialog
        purchaseId={11}
        open={open}
        onOpenChange={() => {}}
      />
    </QueryClientProvider>,
  );
}

describe("SendWhatsAppDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("open", vi.fn());
  });

  it("shows the server-owned template and resolved recipient", async () => {
    mockedDraft.mockResolvedValue(draft);
    renderDialog();
    expect(await screen.findByText(/Purchase Order: PO-2026-000011/)).toBeInTheDocument();
    // Supplier name appears both in the "To" line and the template.
    expect(screen.getAllByText(/Acme Traders/).length).toBeGreaterThan(0);
    expect(screen.getByText(/\+8801882000000/)).toBeInTheDocument();
  });

  it("records prepared, opens wa.me, marks opened, then confirms sent", async () => {
    mockedDraft.mockResolvedValue(draft);
    mockedPrepare.mockResolvedValue({
      id: 77,
      status: "prepared",
      recipientPhone: "8801882000000",
      waMeUrl: "https://wa.me/8801882000000?text=hello",
      purchaseRevision: 1,
    });
    mockedMarkOpened.mockResolvedValue(undefined);
    mockedConfirm.mockResolvedValue(undefined);

    renderDialog();
    await screen.findByText(/Purchase Order: PO-2026-000011/);
    await userEvent.click(screen.getByTestId("whatsapp-open"));

    await waitFor(() => {
      expect(mockedPrepare).toHaveBeenCalledWith(11, {
        message: draft.message,
        useWhatsAppNumber: undefined,
      });
    });
    await waitFor(() => {
      expect(vi.mocked(window.open)).toHaveBeenCalledWith(
        "https://wa.me/8801882000000?text=hello",
        "_blank",
        "noopener,noreferrer",
      );
    });
    await waitFor(() => {
      expect(mockedMarkOpened).toHaveBeenCalledWith(11, 77);
    });
    // The footer now offers the manual confirmation.
    expect(await screen.findByTestId("whatsapp-confirm-sent")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("whatsapp-confirm-sent"));
    await waitFor(() => {
      expect(mockedConfirm).toHaveBeenCalledWith(11, 77);
    });
  });

  it("lets the user pick the phone number explicitly", async () => {
    mockedDraft.mockResolvedValue(draft);
    mockedPrepare.mockResolvedValue({
      id: 78,
      status: "prepared",
      recipientPhone: "8801711000000",
      waMeUrl: "https://wa.me/8801711000000?text=hello",
      purchaseRevision: 1,
    });
    mockedMarkOpened.mockResolvedValue(undefined);

    renderDialog();
    await screen.findByText(/Purchase Order: PO-2026-000011/);
    await userEvent.click(screen.getByRole("button", { name: "Phone" }));
    expect(screen.getByText(/\+8801711000000/)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("whatsapp-open"));
    await waitFor(() => {
      expect(mockedPrepare).toHaveBeenCalledWith(11, {
        message: draft.message,
        useWhatsAppNumber: false,
      });
    });
  });

  it("saves the edited message as the business default and shows the reset affordance", async () => {
    mockedDraft.mockResolvedValue({ ...draft, usesCustomTemplate: true });
    mockedSaveTemplate.mockResolvedValue(undefined);
    mockedResetTemplate.mockResolvedValue(undefined);
    renderDialog();
    await screen.findByText(/Purchase Order: PO-2026-000011/);
    await userEvent.click(screen.getByTestId("whatsapp-save-default"));
    await waitFor(() => {
      expect(mockedSaveTemplate).toHaveBeenCalledWith("whatsapp", draft.message);
    });
    await userEvent.click(screen.getByTestId("whatsapp-reset-default"));
    await waitFor(() => {
      expect(mockedResetTemplate).toHaveBeenCalledWith("whatsapp");
    });
  });

  it("shows the backend reason and disables sending when it cannot send", async () => {
    mockedDraft.mockResolvedValue({
      ...draft,
      canSend: false,
      reason: "This purchase has no supplier to message.",
      recipientPhone: null,
      recipientSource: null,
      alternativePhone: null,
    });
    renderDialog();
    expect(
      await screen.findByText(/no supplier to message/),
    ).toBeInTheDocument();
    expect(screen.getByTestId("whatsapp-open")).toBeDisabled();
    expect(mockedPrepare).not.toHaveBeenCalled();
  });

  it("does not fetch the draft while closed", () => {
    renderDialog(false);
    expect(mockedDraft).not.toHaveBeenCalled();
  });
});
