import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import InvestigationDashboard from "./InvestigationDashboard";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/api/axios", () => ({ default: { get } }));

afterEach(() => {
  vi.clearAllMocks();
  useSessionStore.getState().clearSession();
});

it("offers filtered incident totals and case drill-through without write controls for viewers", async () => {
  useSessionStore.setState({ businessId: 2, permissions: ["audit.view", "loss_prevention.case_view"],
    locations: [{ id: 3, name: "Outlet 3", status: "active", locationCode: null, locationType: "store", isDefault: true }] });
  get.mockResolvedValue({ data: { data: {
    summary: { incidents: 1, potentialExposure: "120.50", preventedExposure: "5.00", confirmedLoss: "100.00", recovered: "40.00", netConfirmedLoss: "60.00" },
    rows: [{ id: 42, title: "Refund review", incidentDate: "2026-12-02", locationId: 3, category: "refund_loss", status: "closed",
      outcome: "operational_error", confirmedLoss: "100.00", recovered: "40.00", netConfirmedLoss: "60.00" }], hasNext: false,
  } } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><MemoryRouter><InvestigationDashboard /></MemoryRouter></QueryClientProvider>);

  expect(await screen.findByRole("link", { name: /LP-42.*Refund review/ })).toHaveAttribute("href", "/loss-prevention/cases/42");
  expect(screen.getByText("Prevented exposure (estimate)")).toBeInTheDocument();
  expect(screen.getByText("Net confirmed loss")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Open case" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Export cases" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Incident from"), { target: { value: "2026-12-01" } });
  fireEvent.change(screen.getByLabelText("Location"), { target: { value: "3" } });
  fireEvent.change(screen.getByLabelText("Category"), { target: { value: "refund_loss" } });
  fireEvent.change(screen.getByLabelText("Outcome"), { target: { value: "operational_error" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
  await waitFor(() => expect(get).toHaveBeenCalledWith("/loss-prevention/cases", {
    params: { from: "2026-12-01", locationId: "3", category: "refund_loss", outcome: "operational_error", page: 1 },
  }));
  view.unmount();
});
