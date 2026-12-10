import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import LossPreventionPage from "./LossPreventionPage";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/api/axios", () => ({ default: { get, post } }));

afterEach(() => {
  vi.clearAllMocks();
  useSessionStore.getState().clearSession();
});

it("shows a scoped evidence link and sends a versioned false-positive review", async () => {
  useSessionStore.setState({ businessId: 5, permissions: ["audit.view", "loss_prevention.review"],
    locations: [{ id: 7, name: "Outlet 7", locationCode: null, locationType: "store", status: "active", isDefault: true }] });
  const date = "2026-12-10T09:00:00Z";
  const alert = { id: 42, status: "new", severity: 3, locationId: 7, ruleKey: "cash_variance", name: "Register cash variance",
    category: "Cash", ruleRevision: 2, occurrenceCount: 1, lastSeenAt: date, reviewerName: null };
  let reviewed = false;
  get.mockImplementation(async (path: string) => {
    if (path.endsWith("/rules")) return { data: { data: [] } };
    if (path.endsWith("/alerts")) return { data: { data: { rows: reviewed ? [] : [alert], hasNext: false } } };
    if (path.endsWith("/42")) return { data: { data: {
      ...alert, status: reviewed ? "false_positive" : "new", version: reviewed ? 2 : 1, reviewerUserId: null, firstSeenAt: date,
      reviewActions: reviewed ? ["note", "reopen"] : ["note", "false_positive"],
      ruleSnapshot: { title: alert.name, threshold: 200, unit: "BDT", review: "Review the drawer movements.", limitation: "Closing count." },
      evidence: [{ id: 1, detectedAt: date, evidence: { auditEventId: 210, entityType: "register_session", entityId: 50,
        recordedAt: date, actual: 400, expected: 680, measuredValue: 280, exposure: 280, approved: false,
        matches: null, sampleSize: null, priorityReason: "The measured value met the configured threshold." } }],
      history: reviewed ? [{ id: 1, recordedAt: date, actorUserId: 55, action: "loss_prevention.alert.false_positive",
        metadata: { reason: "Drawer recount confirmed the cash" } }] : [],
    } } };
    throw new Error(`Unexpected request: ${path}`);
  });
  post.mockImplementation(async () => {
    reviewed = true;
    return { data: { data: { id: 42, status: "false_positive", version: 2 } } };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><MemoryRouter><LossPreventionPage /></MemoryRouter></QueryClientProvider>);

  fireEvent.click(await screen.findByRole("button", { name: "Register cash variance" }));
  const link = await screen.findByRole("link", { name: /Audit #210/ });
  expect(link).toHaveAttribute("href", "/audit-logs?auditEventId=210");
  fireEvent.change(screen.getByLabelText("Review action"), { target: { value: "false_positive" } });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Drawer recount confirmed the cash" } });
  fireEvent.click(screen.getByRole("button", { name: "Save review" }));
  await waitFor(() => expect(post).toHaveBeenCalledWith("/loss-prevention/alerts/42/actions", {
    action: "false_positive", version: 1, reason: "Drawer recount confirmed the cash",
  }));
  expect(await screen.findByText("Drawer recount confirmed the cash")).toBeInTheDocument();
  expect(await screen.findByText("No alerts match these filters.")).toBeInTheDocument();
  view.unmount();
});
