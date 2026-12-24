import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SendEmailDialog } from "./SendEmailDialog";

vi.mock("../../purchaseComms.api", () => ({
  getEmailDraftApi: vi.fn(),
  savePoTemplateApi: vi.fn(),
  resetPoTemplateApi: vi.fn(),
}));
import { getEmailDraftApi, savePoTemplateApi } from "../../purchaseComms.api";

const mockedDraft = vi.mocked(getEmailDraftApi);
const mockedSaveTemplate = vi.mocked(savePoTemplateApi);

const draft = {
  canSend: true,
  reason: null,
  purchaseOrderNumber: "PO-2026-000011",
  supplierName: "Acme Traders",
  to: "acme@example.test",
  subject: "Purchase Order PO-2026-000011 - Test Biz",
  message: "Dear Acme Traders,\n\nPlease find attached our purchase order.",
  attachmentFilename: "PO-2026-000011.pdf",
  itemCount: 2,
  purchaseRevision: 1,
  usesCustomTemplate: false,
};

// The dialog uses the send mutation hook (real TanStack Query over the
// mocked api module) — mock the send entry separately.
vi.mock("../../hooks/usePurchaseCommunications", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../hooks/usePurchaseCommunications")
  >();
  return {
    ...actual,
    useSendPurchaseEmail: vi.fn(() => sendMutationMock),
    useRetryPurchaseEmail: vi.fn(() => retryMutationMock),
  };
});

const sendMutationMock = {
  mutateAsync: vi.fn(),
  isPending: false,
  reset: vi.fn(),
};
const retryMutationMock = { mutate: vi.fn(), isPending: false };

function renderDialog(open = true) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SendEmailDialog purchaseId={11} open={open} onOpenChange={() => {}} />
    </QueryClientProvider>,
  );
}

describe("SendEmailDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMutationMock.mutateAsync.mockReset();
    sendMutationMock.isPending = false;
  });

  it("prefills to/subject/message from the server draft", async () => {
    mockedDraft.mockResolvedValue(draft);
    renderDialog();
    expect(await screen.findByTestId("po-email-to", {}, { timeout: 5_000 })).toHaveValue(
      "acme@example.test",
    );
    expect(screen.getByTestId("po-email-subject")).toHaveValue(
      "Purchase Order PO-2026-000011 - Test Biz",
    );
    expect(screen.getByTestId("po-email-message")).toHaveValue(draft.message);
  });

  it("sends the composed email", async () => {
    mockedDraft.mockResolvedValue(draft);
    sendMutationMock.mutateAsync.mockResolvedValue({
      id: 9,
      status: "sent",
      to: draft.to,
      subject: draft.subject,
      provider: "resend",
      providerMessageId: "msg-1",
      errorMessage: null,
      attachmentFilename: draft.attachmentFilename,
      dryRun: false,
    });
    renderDialog();
    await screen.findByTestId("po-email-to");
    await userEvent.click(screen.getByTestId("po-email-send"));
    await waitFor(() => {
      expect(sendMutationMock.mutateAsync).toHaveBeenCalledWith({
        to: "acme@example.test",
        subject: draft.subject,
        message: draft.message,
      });
    });
  });

  it("blocks send with an invalid recipient address", async () => {
    mockedDraft.mockResolvedValue(draft);
    renderDialog();
    await screen.findByTestId("po-email-to");
    await userEvent.clear(screen.getByTestId("po-email-to"));
    await userEvent.type(screen.getByTestId("po-email-to"), "not-an-email");
    expect(screen.getByTestId("po-email-send")).toBeDisabled();
    expect(sendMutationMock.mutateAsync).not.toHaveBeenCalled();
  });

  it("shows the duplicate warning with a Send anyway escape hatch", async () => {
    mockedDraft.mockResolvedValue(draft);
    sendMutationMock.mutateAsync.mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          code: "DUPLICATE_SEND",
          message: "An email to this address was sent less than 5 minutes ago.",
        },
      },
    });
    renderDialog();
    await screen.findByTestId("po-email-to");
    await userEvent.click(screen.getByTestId("po-email-send"));
    expect(
      await screen.findByText(/sent less than 5 minutes ago/),
    ).toBeInTheDocument();
    // The primary send is disabled while the warning is up; the escape
    // hatch re-sends with confirmDuplicate.
    expect(screen.getByTestId("po-email-send")).toBeDisabled();
    sendMutationMock.mutateAsync.mockResolvedValueOnce({
      id: 10,
      status: "sent",
      to: draft.to,
      subject: draft.subject,
      provider: "resend",
      providerMessageId: "msg-2",
      errorMessage: null,
      attachmentFilename: draft.attachmentFilename,
      dryRun: false,
    });
    await userEvent.click(screen.getByTestId("po-email-send-anyway"));
    await waitFor(() => {
      expect(sendMutationMock.mutateAsync).toHaveBeenLastCalledWith(
        expect.objectContaining({ confirmDuplicate: true }),
      );
    });
  });

  it("shows the backend reason and disables sending when it cannot send", async () => {
    mockedDraft.mockResolvedValue({
      ...draft,
      canSend: false,
      reason: "This purchase has no supplier to email.",
      to: null,
    });
    renderDialog();
    expect(
      await screen.findByText(/no supplier to email/),
    ).toBeInTheDocument();
    expect(screen.getByTestId("po-email-send")).toBeDisabled();
  });

  it("saves the composed email as the business default", async () => {
    mockedDraft.mockResolvedValue(draft);
    mockedSaveTemplate.mockResolvedValue(undefined);
    renderDialog();
    await screen.findByTestId("po-email-to");
    await userEvent.click(screen.getByTestId("po-email-save-default"));
    await waitFor(() => {
      expect(mockedSaveTemplate).toHaveBeenCalledWith("email", draft.message);
    });
  });

  it("shows the revision being sent when past revision 1", async () => {
    mockedDraft.mockResolvedValue({ ...draft, purchaseRevision: 3 });
    renderDialog();
    expect(
      await screen.findByText(/Sending revision 3/),
    ).toBeInTheDocument();
  });

  it("does not fetch the draft while closed", () => {
    renderDialog(false);
    expect(mockedDraft).not.toHaveBeenCalled();
  });
});
