import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SupplierResponseSection } from "./SupplierResponseSection";

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    hasPermission: (permission: string) =>
      permission === "purchases.edit" ? canEditMock : false,
  }),
}));

const recordMutationMock = {
  mutateAsync: vi.fn(),
  isPending: false,
};

vi.mock("../../hooks/usePurchaseCommunications", () => {
  const unusedMutation = () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    reset: vi.fn(),
  });
  return {
    purchaseCommsKeys: { all: ["purchases", "communications"] },
    usePurchaseCommunications: vi.fn(() => ({
      isLoading: false,
      data: { pages: [{ communications: [], total: 0 }], pageParams: [0] },
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    })),
    useSupplierResponses: vi.fn(() => responsesMock),
    useRecordSupplierResponse: vi.fn(() => recordMutationMock),
    useRetryPurchaseEmail: vi.fn(unusedMutation),
    useConfirmWhatsAppSent: vi.fn(unusedMutation),
    usePrepareWhatsApp: vi.fn(unusedMutation),
    useMarkWhatsAppOpened: vi.fn(unusedMutation),
    useSendPurchaseEmail: vi.fn(unusedMutation),
  };
});

let canEditMock = true;
let responsesMock: {
  isLoading: boolean;
  data: {
    responses: {
      id: number;
      responseStatus: string;
      notes: string | null;
      respondedAt: string | null;
      createdAt: string;
      actorName: string | null;
    }[];
    total: number;
  } | null;
} = { isLoading: false, data: null };

function renderSection(props: {
  currentStatus?: "awaiting_response" | "accepted" | "rejected" | "changes_requested" | "partially_accepted";
  hasSupplier?: boolean;
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SupplierResponseSection
        purchaseId={11}
        currentStatus={props.currentStatus ?? "awaiting_response"}
        supplierResponseAt={props.currentStatus ? "2026-11-25T09:30:00Z" : null}
        hasSupplier={props.hasSupplier ?? true}
      />
    </QueryClientProvider>,
  );
}

describe("SupplierResponseSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canEditMock = true;
    responsesMock = { isLoading: false, data: null };
  });

  it("shows the current response status with its label", () => {
    renderSection({ currentStatus: "accepted" });
    expect(screen.getByTestId("purchase-response-status")).toHaveTextContent(
      "Supplier accepted",
    );
    // The separation rule is stated to the user.
    expect(
      screen.getByText(/acceptance here does not mean goods received/),
    ).toBeInTheDocument();
  });

  it("renders the append-only response history with notes", () => {
    responsesMock = {
      isLoading: false,
      data: {
        responses: [
          {
            id: 9,
            responseStatus: "changes_requested",
            notes: "Wants a price change.",
            respondedAt: "2026-11-26T08:00:00Z",
            createdAt: "2026-11-26T08:00:00Z",
            actorName: "Test Owner",
          },
          {
            id: 8,
            responseStatus: "accepted",
            notes: null,
            respondedAt: "2026-11-25T09:30:00Z",
            createdAt: "2026-11-25T09:30:00Z",
            actorName: "Test Owner",
          },
        ],
        total: 2,
      },
    };
    renderSection({ currentStatus: "changes_requested" });
    // The current badge AND the history row both carry the label.
    expect(screen.getAllByText("Changes requested").length).toBe(2);
    expect(screen.getByText("Supplier accepted")).toBeInTheDocument();
    expect(screen.getByText(/Wants a price change/)).toBeInTheDocument();
  });

  it("records a response through the dialog (status + notes + date)", async () => {
    const userEvent = (await import("@testing-library/user-event")).default;
    recordMutationMock.mutateAsync.mockResolvedValue({ id: 10 });
    renderSection();
    await userEvent.click(screen.getByTestId("purchase-record-response"));
    await userEvent.click(screen.getByTestId("supplier-response-submit"));
    await waitFor(() => {
      expect(recordMutationMock.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ responseStatus: "accepted" }),
      );
    });
  });

  it("hides the record button without purchases.edit", () => {
    canEditMock = false;
    renderSection();
    expect(screen.queryByTestId("purchase-record-response")).toBeNull();
    // History remains readable.
    expect(screen.getByTestId("purchase-response-status")).toBeInTheDocument();
  });

  it("disables recording for walk-in purchases (no supplier)", () => {
    renderSection({ hasSupplier: false });
    expect(screen.getByTestId("purchase-record-response")).toBeDisabled();
  });
});
