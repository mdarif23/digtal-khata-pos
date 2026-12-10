import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import { DetectionPreviewPanel } from "./DetectionPreviewPanel";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/api/axios", () => ({ default: { get, post } }));

afterEach(() => {
  vi.clearAllMocks();
  useSessionStore.getState().clearSession();
});

it("previews only the submitted rule, location, and minimum sample", async () => {
  useSessionStore.setState({
    businessId: 5, locations: [{ id: 2, name: "Uttara", locationCode: null, locationType: "store", isDefault: true, status: "active" }],
  });
  get.mockResolvedValue({ data: { data: [
    { id: "cash_variance", name: "Register cash variance", unit: "BDT", threshold: 200, limitation: "Closing count." },
    { id: "branch_refund_rate", name: "Branch refund rate", unit: "percent", threshold: 10, limitation: "Same-window cohort." },
  ] } });
  post.mockResolvedValue({ data: { data: {
    name: "Branch refund rate", threshold: 10, unit: "percent", since: "2026-12-03T00:00:00Z", asOf: "2026-12-10T00:00:00Z",
    review: "Review the branch's refund records.", limitation: "Same-window cohort.", hasMore: false,
    rows: [{ auditEventId: null, entityType: "location", entityId: 2, locationId: 2, recordedAt: null, actual: 20,
      expected: null, measuredValue: 20, exposure: null, matches: 6, sampleSize: 30, approved: false, severity: "high",
      priorityReason: "The branch rate reached twice the threshold." }],
  } } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><DetectionPreviewPanel /></QueryClientProvider>);
  expect(get).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByText("Detection rule preview")); });
  const rule = await screen.findByLabelText("Rule");
  fireEvent.change(rule, { target: { value: "branch_refund_rate" } });
  fireEvent.change(screen.getByLabelText("Location"), { target: { value: "2" } });
  fireEvent.change(screen.getByLabelText("Minimum checkout sample"), { target: { value: "25" } });
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Preview matches" }));

  await waitFor(() => expect(post).toHaveBeenCalledWith("/loss-prevention/rules/preview", {
    ruleId: "branch_refund_rate", threshold: 10, days: 7, minimumSamples: 25, includeApproved: true, locationId: 2,
  }));
  expect(await screen.findByText("6 refunded sales out of 30 checkouts")).toBeInTheDocument();
  view.unmount();
});
