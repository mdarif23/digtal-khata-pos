import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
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
    useConfirmWhatsAppSent: vi.fn(() => confirmMock),
    usePrepareWhatsApp: vi.fn(unusedMutation),
    useMarkWhatsAppOpened: vi.fn(unusedMutation),
    useSendPurchaseEmail: vi.fn(unusedMutation),
    useSavePoTemplate: vi.fn(unusedMutation),
    useResetPoTemplate: vi.fn(unusedMutation),
  };
});

import { useRetryPurchaseEmail } from "../../hooks/usePurchaseCommunications";

let canCommunicateMock = true;
let historyMock: {
  isLoading: boolean;
  data: {
    pages: {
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
    }[];
    pageParams: number[];
  } | null;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: ReturnType<typeof vi.fn>;
} = {
  isLoading: false,
  data: null,
  hasNextPage: false,
  isFetchingNextPage: false,
  fetchNextPage: vi.fn(),
};
const retryMock = { mutate: vi.fn(), isPending: false };
const confirmMock = { mutate: vi.fn(), isPending: false };

function comm(overrides: Partial<{ id: number; channel: string; status: string; messageSnapshot: string | null; subject: string | null; recipient: string | null }> = {}) {
  return {
    id: overrides.id ?? 5,
    channel: overrides.channel ?? "email",
    status: overrides.status ?? "sent",
    recipient: overrides.recipient === undefined ? "acme@example.test" : overrides.recipient,
    subject: overrides.subject ?? null,
    messageSnapshot: overrides.messageSnapshot ?? null,
    errorMessage: null,
    providerMessageId: null,
    purchaseRevision: 1,
    createdAt: "2026-11-29T10:00:00Z",
    sentAt: null,
    actorName: "Test Owner",
  };
}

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
    confirmMock.isPending = false;
    historyMock = {
      isLoading: false,
      data: null,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    };
  });

  it("shows failed email rows with a Retry control and confirmable WhatsApp rows with Mark as sent", () => {
    historyMock = {
      ...historyMock,
      data: {
        pages: [
          {
            communications: [
              comm({ id: 5, channel: "email", status: "failed", subject: "PO" }),
              comm({
                id: 6,
                channel: "whatsapp",
                status: "prepared",
                messageSnapshot: "Hello supplier",
                recipient: "8801711000000",
              }),
              comm({ id: 7, channel: "whatsapp", status: "confirmed" }),
            ],
            total: 3,
          },
        ],
        pageParams: [0],
      },
    };
    renderSection();
    expect(screen.getByTestId("purchase-send-email")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    // Retry only on the failed EMAIL row (id 5).
    expect(screen.getByTestId("purchase-comm-retry-5")).toBeInTheDocument();
    // Mark as sent on the unconfirmed WhatsApp rows (5 excluded — email).
    expect(screen.getByTestId("purchase-comm-confirm-6")).toBeInTheDocument();
    expect(screen.queryByTestId("purchase-comm-confirm-5")).toBeNull();
    // Send again only on the CONFIRMED row (id 7), not the prepared one.
    expect(screen.getByTestId("purchase-comm-send-again-7")).toBeInTheDocument();
    expect(screen.queryByTestId("purchase-comm-send-again-6")).toBeNull();
  });

  it("expands the message snapshot on demand", async () => {
    const userEvent = (await import("@testing-library/user-event")).default;
    historyMock = {
      ...historyMock,
      data: {
        pages: [
          {
            communications: [
              comm({ id: 5, messageSnapshot: "Hello supplier,\nPO details" }),
            ],
            total: 1,
          },
        ],
        pageParams: [0],
      },
    };
    renderSection();
    expect(screen.queryByText(/Hello supplier,/)).toBeNull();
    await userEvent.click(screen.getByTestId("purchase-comm-expand-5"));
    expect(screen.getByText(/Hello supplier,/)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("purchase-comm-expand-5"));
    expect(screen.queryByText(/Hello supplier,/)).toBeNull();
  });

  it("loads older communications via offset pagination", async () => {
    const userEvent = (await import("@testing-library/user-event")).default;
    historyMock = {
      ...historyMock,
      data: {
        pages: [{ communications: [comm({ id: 5 })], total: 25 }],
        pageParams: [0],
      },
      hasNextPage: true,
    };
    renderSection();
    const button = screen.getByTestId("purchase-comm-load-more");
    expect(button).toHaveTextContent(/1 of 25/);
    await userEvent.click(button);
    expect(historyMock.fetchNextPage).toHaveBeenCalled();
  });

  it("calls the retry mutation for a failed email and confirm-sent for a prepared WhatsApp", async () => {
    const userEvent = (await import("@testing-library/user-event")).default;
    historyMock = {
      ...historyMock,
      data: {
        pages: [
          {
            communications: [
              comm({ id: 5, channel: "email", status: "failed" }),
              comm({ id: 6, channel: "whatsapp", status: "opened" }),
            ],
            total: 2,
          },
        ],
        pageParams: [0],
      },
    };
    renderSection();
    await userEvent.click(screen.getByTestId("purchase-comm-retry-5"));
    expect(retryMock.mutate).toHaveBeenCalledWith(5, expect.anything());
    await userEvent.click(screen.getByTestId("purchase-comm-confirm-6"));
    expect(confirmMock.mutate).toHaveBeenCalledWith(6, expect.anything());
  });

  it("shows send buttons only with purchases.communicate and hides row actions without it", () => {
    canCommunicateMock = false;
    historyMock = {
      ...historyMock,
      data: {
        pages: [
          {
            communications: [
              comm({ id: 5, channel: "email", status: "failed" }),
            ],
            total: 1,
          },
        ],
        pageParams: [0],
      },
    };
    renderSection();
    // History rows render; only the ACTIONS are hidden without the permission.
    expect(screen.queryByText(/No communication recorded yet/)).toBeNull();
    expect(screen.getByTestId("purchase-comm-5")).toBeInTheDocument();
    expect(screen.queryByTestId("purchase-send-email")).toBeNull();
    expect(screen.queryByTestId("purchase-send-whatsapp")).toBeNull();
    expect(screen.queryByTestId("purchase-comm-retry-5")).toBeNull();
  });

  it("shows the empty state when there is no history", () => {
    historyMock = { ...historyMock, data: { pages: [{ communications: [], total: 0 }], pageParams: [0] } };
    renderSection();
    expect(screen.getByText(/No communication recorded yet with Acme Traders/)).toBeInTheDocument();
  });

  it("invalidates and reloads via the retry mutation hook wiring", async () => {
    // The hooks are wired through the mocked module — confirm the section
    // pulled the right hook at render time.
    renderSection();
    await waitFor(() => {
      expect(useRetryPurchaseEmail).toHaveBeenCalledWith(11);
    });
  });
});
