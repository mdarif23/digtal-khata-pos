import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import api from "@/api/axios";
import { SupplierQualityPanel } from "./SupplierQualityPanel";

vi.mock("@/api/axios", () => ({ default: { get: vi.fn(), post: vi.fn() } }));
vi.mock("@/hooks/usePermissions", () => ({ usePermissions: () => ({ hasPermission: () => true }) }));

describe("Supplier quality inspections", () => {
  it("requires an explicit inspected quantity and records attributed and unattributed defects separately", async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { data: {
      receipts: [{
        id: 19, purchaseItemId: 5, deliveredQuantity: 1000, acceptedQuantity: 975, rejectedQuantity: 25,
        receivedAt: "2026-01-09T11:00:00Z", rejectionCategory: "damaged", rejectionReason: "Damaged packaging", review: null,
      }], hasNextPage: false,
    } } });
    vi.mocked(api.post).mockResolvedValue({ data: { success: true } });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}>
      <SupplierQualityPanel purchaseId={8} items={[]} />
    </QueryClientProvider>);
    await user.click(screen.getByText("Supplier quality inspections"));
    await user.click(await screen.findByRole("button", { name: "Verify inspection" }));
    expect(screen.getByLabelText("Inspected base units")).toHaveValue(null);
    await user.type(screen.getByLabelText("Inspected base units"), "1000");
    await user.clear(screen.getByLabelText("Verified supplier defects"));
    await user.type(screen.getByLabelText("Verified supplier defects"), "24");
    await user.clear(screen.getByLabelText("Defects with unknown cause"));
    await user.type(screen.getByLabelText("Defects with unknown cause"), "1");
    await user.type(screen.getByLabelText("Inspection findings and evidence references"), "Receiving inspection and photographs reviewed.");
    await user.click(screen.getByRole("button", { name: "Save verified inspection" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/purchases/8/supplier-quality/19", {
      expectedRevision: 0, inspectedQuantity: 1000, supplierDefects: 24, otherDefects: 0, unattributedDefects: 1,
      evidence: "Receiving inspection and photographs reviewed.",
    }));
  });
});
