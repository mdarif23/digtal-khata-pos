import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import EmployeeExceptionsPage from "./EmployeeExceptionsPage";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/api/axios", () => ({ default: { get } }));

afterEach(() => {
  vi.clearAllMocks();
  useSessionStore.getState().clearSession();
});

it("shows eligible rates with counts and samples and sends location and role filters", async () => {
  useSessionStore.setState({ businessId: 5,
    locations: [{ id: 7, name: "Outlet 7", locationCode: null, locationType: "store", status: "active", isDefault: true }] });
  get.mockResolvedValue({ data: { data: {
    from: "2026-11-01", to: "2026-11-30", minimumSample: 20, hasNext: false,
    rows: [{ employeeId: 6, employee: "Test Cashier", locationId: 7, location: "Outlet 7", role: "Cashier", channel: "pos",
      completedSales: 20, manualDiscounts: { count: 1, sample: 20, percentage: 5 },
      priceOverrides: { count: 1, sample: 19, percentage: null }, approvedBelowMinimum: 1 }],
  } } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><MemoryRouter><EmployeeExceptionsPage /></MemoryRouter></QueryClientProvider>);

  expect(await screen.findByText("1 / 20 (5.0%)")).toBeInTheDocument();
  expect(screen.getByText("1 / 19")).toBeInTheDocument();
  expect(screen.getByText(/review authorization and assigned duties/i)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Location"), { target: { value: "7" } });
  fireEvent.change(screen.getByLabelText("Role at checkout"), { target: { value: "Cashier" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
  await waitFor(() => expect(get).toHaveBeenCalledWith("/loss-prevention/employee-exceptions", {
    params: { locationId: "7", role: "Cashier", page: 1 },
  }));
  view.unmount();
});
