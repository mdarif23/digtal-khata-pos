import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { beforeEach, it, expect, vi } from "vitest";
import { BusinessOperationsPage } from "./BusinessOperationsPage";

const state = vi.hoisted(() => ({ patch: vi.fn(), get: vi.fn(), refresh: vi.fn(), notify: vi.fn() }));
vi.mock("@/auth/sessionStore", () => ({
  useSessionStore: (select: (s: object) => unknown) =>
    select({ businessId: 9, businessMode: "omnichannel" }),
}));
vi.mock("@/hooks/usePermissions", () => ({ usePermissions: () => ({ hasPermission: () => true }) }));
vi.mock("@/api/axios", () => ({
  default: { patch: state.patch, get: state.get },
  refreshSessionContext: state.refresh,
}));
vi.mock("@/components/ui/toast", () => ({ toast: { add: state.notify } }));

function mount(overrides: Record<string, unknown> = {}, block: string | null = null) {
  const operations = {
    mode: overrides.mode ?? "omnichannel",
    subscription: { accessMode: "full" },
    counts: {
      activeLocations: 1,
      activeRegisters: 1,
      connectedChannels: 0,
      hostedStorefronts: 0,
      products: 5,
    },
    readiness: {},
    channels: {
      blocked: { mode: block },
      impact: {
        name: "Dhaka Market",
        stores: [],
        hosted: [],
        orders: 0,
        unpaid: 0,
        holds: 0,
        shifts: 0,
        carts: 0,
        allocations: 0,
        conflicts: 0,
        terminals: 1,
        revision: "review-9",
        ...overrides,
      },
    },
  };
  state.get.mockResolvedValue({ data: { operations } });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <BusinessOperationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.findByText("Online selling");
}
beforeEach(() => {
  vi.clearAllMocks();
});
it("requires terminal reconciliation and sends the reviewed change only once", async () => {
  await mount();
  fireEvent.click(screen.getByText("Online only"));
  expect(state.patch).not.toHaveBeenCalled();
  expect(screen.getByText("Confirm change")).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByText("Confirm change"));
  await waitFor(() => expect(state.refresh).toHaveBeenCalledOnce());
  expect(state.patch).toHaveBeenCalledWith("/businesses/9/mode", {
    mode: "online_only",
    revision: "review-9",
    devicesSynced: true,
  });
  expect(state.patch).toHaveBeenCalledOnce();
});
it("identifies draft stores and paused links and cancels without saving", async () => {
  await mount({
    hosted: [{ id: 7, name: "Old shop", status: "draft" }],
    stores: [{ id: 2, name: "Market", status: "paused" }],
  });
  fireEvent.click(screen.getByText("Physical shop only"));
  expect(screen.getByText(/Archive Old shop/)).toBeInTheDocument();
  expect(screen.getByText(/Disconnect Market/)).toBeInTheDocument();
  expect(screen.getByText("Confirm change")).toBeDisabled();
  fireEvent.click(screen.getByText("Cancel"));
  expect(screen.queryByText("Confirm change")).toBeNull();
  expect(state.patch).not.toHaveBeenCalled();
});
it("respects the server restriction even with cached settings access", async () => {
  await mount({}, "permission");
  expect(screen.getByText("Online only").closest("button")).toBeDisabled();
});

const labels = {
  physical_only: "Physical shop only",
  online_only: "Online only",
  omnichannel: "Physical + online",
} as const;
const modes = Object.keys(labels) as (keyof typeof labels)[];
for (const from of modes) {
  for (const to of modes.filter((candidate) => candidate !== from)) {
    it("reviews " + from + " to " + to + " before submitting", async () => {
      await mount({ mode: from, terminals: 0, sources: 1, registers: 1, keys: 1, hooks: 1 });
      expect(screen.getByText(labels[from]).closest("button")).toBeDisabled();
      fireEvent.click(screen.getByText(labels[to]));
      expect(state.patch).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Confirm change"));
      await waitFor(() => expect(state.patch).toHaveBeenCalledOnce());
      expect(state.patch).toHaveBeenCalledWith("/businesses/9/mode", {
        mode: to, revision: "review-9", devicesSynced: false,
      });
    });
  }
}
