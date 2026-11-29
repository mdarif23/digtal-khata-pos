import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommunicationSection } from "./CommunicationSection";

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    hasPermission: (permission: string) =>
      permission === "purchases.communicate" ? canCommunicateMock : false,
  }),
}));

vi.mock("../../hooks/usePurchaseCommunications", () => {
  const unusedMutation = () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    reset: vi.fn(),
  });
  return {
    // The child dialogs import the other hooks — stub every export.
    purchaseCommsKeys: { all: ["purchases", "communications"] },
    usePurchaseCommunications: vi.fn(() => historyMock),
    useRetryPurchaseEmail: vi.fn(() => retryMock),
    usePrepareWhatsApp: vi.fn(unusedMutation),
    useMarkWhatsAppOpened: vi.fn(unusedMutation),
    useConfirmWhatsAppSent: vi.fn(unusedMutation),
    useSendPurchaseEmail: vi.fn(unusedMutation),
  };
});

import { useRetryPurchaseEmail } from "../../hooks/usePurchaseCommunications";

let canCommunicateMock = true;
let historyMock: ReturnType<typeof Object> & {
  isLoading: boolean;
  data: {
    communications: {
      id: number;
      channel: string;
      status: string;
      recipient: string | null;
      subject: string | null;
      messageSnapshot: string | null;
      errorMessage: string | null;
      providerMessageId: string | null;
      purchaseRevision: number;
      createdAt: string;
      sentAt: string | null;
      actorName: string | null;
    }[];
    total: number;
  } | null;
} = { isLoading: false, data: null };
const retryMock = { mutate: vi.fn(), isPending: false };

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <CommunicationSection purchaseId={11} supplierName="Acme Traders" />
    </QueryClientProvider>,
  );
}

describe("CommunicationSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canCommunicateMock = true;
    retryMock.isPending = false;
  });

  it("shows failed email rows with a Retry control", () => {
    historyMock = {
      isLoading: false,
      data: {
        communications: [
          {
            id: 5,
            channel: "email",
            status: "failed",
            recipient: "acme@example.test",
            subject: "PO",
            messageSnapshot: null,
            errorMessage: "Resend responded 500: boom",
            providerMessageId: null,
            purchaseRevision: 1,
            createdAt: "2026-11-29T10:00:00Z",
            sentAt: null,
            actorName: "Test Owner",
          },
          {
            id: 6,
            channel: "whatsapp",
            status: "confirmed",
            recipient: "8801711000000",
            subject: null,
            messageSnapshot: null,
            errorMessage: null,
            providerMessageId: null,
            purchaseRevision: 1,
            createdAt: "2026-11-29T09:00:00Z",
            sentAt: "2026-11-29T09:05:00Z",
            actorName: "Test Owner",
          },
        ],
        total: 2,
      },
    };
    renderSection();
    // "Email" appears as both the send button and the channel label —
    // assert presence, not uniqueness.
    expect(screen.getAllByText("Email").length).toBeGreaterThan(0);
    expect(screen.getByTestId("purchase-send-email")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("Confirmed sent")).toBeInTheDocument();
    // Retry control only on the failed EMAIL row (id 5), not WhatsApp.
    expect(screen.getByTestId("purchase-comm-retry-5")).toBeInTheDocument();
    expect(screen.queryByTestId("purchase-comm-retry-6")).toBeNull();
  });

  it("calls the retry mutation for a failed email", async () => {
    const userEvent = (await import("@testing-library/user-event")).default;
    historyMock = {
      isLoading: false,
      data: {
        communications: [
          {
            id: 5,
            channel: "email",
            status: "failed",
            recipient: "acme@example.test",
            subject: "PO",
            messageSnapshot: null,
            errorMessage: null,
            providerMessageId: null,
            purchaseRevision: 1,
            createdAt: "2026-11-29T10:00:00Z",
            sentAt: null,
            actorName: null,
          },
        ],
        total: 1,
      },
    };
    renderSection();
    await userEvent.click(screen.getByTestId("purchase-comm-retry-5"));
    expect(useRetryPurchaseEmail).toHaveBeenCalled();
    expect(retryMock.mutate).toHaveBeenCalledWith(5, expect.anything());
  });

  it("hides send buttons without purchases.communicate", () => {
    canCommunicateMock = false;
    historyMock = { isLoading: false, data: null };
    renderSection();
    expect(screen.getByText(/No communication recorded yet/)).toBeInTheDocument();
    expect(screen.queryByTestId("purchase-send-email")).toBeNull();
    expect(screen.queryByTestId("purchase-send-whatsapp")).toBeNull();
    // And no retry controls without the permission either.
    expect(screen.queryByTestId("purchase-comm-retry-5")).toBeNull();
  });
});
