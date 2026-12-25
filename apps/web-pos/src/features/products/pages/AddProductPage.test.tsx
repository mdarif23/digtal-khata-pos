import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSessionStore } from "@/auth/sessionStore";
import api from "@/api/axios";
import AddProductPage from "./AddProductPage";

vi.mock("@/api/axios", () => ({
  default: { get: vi.fn() }, onStoreServer: () => false,
  getActiveBusinessId: () => 4, getActiveLocationId: () => 3,
}));
vi.mock("../hooks/useProductOptions", () => ({
  EMPTY_SELECT_OPTIONS: { units: [], brands: [], suppliers: [], categories: [] },
  useProductSelectOptionsQuery: () => ({}), useProductVariantOptionsQuery: () => ({}),
}));
vi.mock("../ProductMedia", () => ({ ProductMedia: () => null }));

const get = vi.mocked(api.get);
const account = (accessMode: string, id = 1) => ({ data: {
  user: { id }, businesses: [
    { businessId: 3, subscription: { accessMode: "full" } },
    { businessId: 4, subscription: { accessMode } },
  ],
}});
function openForm() {
  useSessionStore.setState({ businessId: 4, businessName: "Trial Store", user: { id: 1 } });
  const router = createMemoryRouter([{ path: "/", element: <AddProductPage /> }]);
  render(<QueryClientProvider client={new QueryClient()}><RouterProvider router={router} /></QueryClientProvider>);
}
afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession();
  get.mockReset();
});

it("warns on entry, checks the active business and unlocks the existing draft after a trial is granted", async () => {
  get.mockResolvedValueOnce(account("read_only")).mockResolvedValueOnce(account("full"));
  openForm();
  const user = userEvent.setup();
  expect(await screen.findByRole("alert")).toHaveTextContent("Trial Store");
  expect(screen.getByRole("link", { name: "Review subscription" })).toHaveAttribute("target", "_blank");
  await user.type(screen.getByLabelText("Product Name"), "Rice");
  expect(screen.getByRole("button", { name: "Read-only" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Check access again" }));
  expect(await screen.findByRole("button", { name: "Create Product" })).toBeEnabled();
  expect(screen.getByLabelText("Product Name")).toHaveValue("Rice");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(get).toHaveBeenCalledTimes(2);
});

it("does not apply a stale membership response for another user", async () => {
  get.mockResolvedValueOnce(account("read_only", 8));
  openForm();
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not verify");
  expect(screen.queryByRole("link", { name: "Review subscription" })).toBeNull();
});

it("keeps weight fractional and separate from currency and marks required dropdowns before validation", async () => {
  get.mockResolvedValueOnce(account("full"));
  openForm();
  const weight = screen.getByLabelText("Weight");
  expect(weight).toHaveAttribute("step", "0.0001");
  expect(weight.closest('[role="group"]')?.querySelector("svg")).toBeNull();
  expect(weight.closest('[role="group"]')).not.toHaveTextContent("BDT");
  expect(screen.getByLabelText("Weight unit")).toHaveValue("kg");
  expect(screen.getByLabelText("Selling price").closest('[role="group"]')).toHaveTextContent("BDT");
  expect(screen.getByLabelText("Low-stock alert quantity")).toHaveAttribute("step", "1");
  for (const name of ["Tracking Type", "Product Unit"]) {
    expect(screen.getByText(name)).toHaveTextContent("*");
    expect(screen.getByRole("combobox", { name: new RegExp(name) })).toHaveAttribute("aria-required", "true");
  }
  await userEvent.type(weight, "0.2500");
  await waitFor(() => expect(weight).toHaveValue(0.25));
});
