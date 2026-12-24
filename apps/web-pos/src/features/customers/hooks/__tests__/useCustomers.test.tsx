import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";

import {
  customerKeys,
  fetchCustomersWithOfflineCache,
  useCustomersQuery,
} from "../useCustomers.js";

vi.mock("@/api/axios.js", () => ({
  default: { get: vi.fn() },
  getActiveBusinessId: () => 1,
}));

vi.mock("@/features/pos/public/customer-catalog", () => ({
  loadCustomersWithCache: vi.fn(),
}));

import axios from "@/api/axios.js";
import { loadCustomersWithCache } from "@/features/pos/public/customer-catalog";

const mockedGet = vi.mocked(axios.get);
const mockedCatalog = vi.mocked(loadCustomersWithCache);

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function Probe() {
  const query = useCustomersQuery();
  if (query.isPending) return <div>loading</div>;
  if (query.error) return <div>error</div>;
  return <div>{(query.data ?? []).map((c) => c.name).join("|")}</div>;
}

function renderProbe(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  );
}

describe("useCustomersQuery (Phase 6 Feature 1 — customers domain)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedCatalog.mockImplementation(async fetcher => ({ data: await fetcher(), fromCache: false }));
  });

  it("loads the customers list and renders it", async () => {
    mockedGet.mockResolvedValueOnce({
      data: [
        { id: 1, name: "Karim", phone: null, address: null },
        { id: 2, name: "Rahima", phone: null, address: null },
      ],
    } as never);
    renderProbe(makeClient());
    await waitFor(() => expect(screen.getByText("Karim|Rahima")).toBeInTheDocument());
    expect(mockedGet).toHaveBeenCalledWith("/customers");
  });

  it("invalidates on the customer.changed signal equivalent and refetches", async () => {
    mockedGet
      .mockResolvedValueOnce({
        data: [{ id: 1, name: "Karim", phone: null, address: null }],
      } as never)
      .mockResolvedValueOnce({
        data: [
          { id: 1, name: "Karim", phone: null, address: null },
          { id: 2, name: "Rahima", phone: null, address: null },
        ],
      } as never);
    const client = makeClient();
    renderProbe(client);
    await waitFor(() => expect(screen.getByText("Karim")).toBeInTheDocument());

    // PosPage's realtime consumer now does exactly this on customerRevision.
    await client.invalidateQueries({ queryKey: customerKeys.all });

    await waitFor(() => expect(screen.getByText("Karim|Rahima")).toBeInTheDocument());
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });

  it("renders cached rows while preserving their offline marker for prefetch consumers", async () => {
    const cached = {
      data: [{ id: 9, name: "Cached Customer", phone: "", address: "" }],
      fromCache: true,
    };
    mockedCatalog.mockResolvedValueOnce(cached);
    const client = makeClient();
    renderProbe(client);
    await waitFor(() =>
      expect(screen.getByText("Cached Customer")).toBeInTheDocument(),
    );
    expect(client.getQueryData(customerKeys.list())).toEqual(cached);
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it("surfaces non-network failures as the query error state", async () => {
    mockedGet.mockRejectedValue({
      response: { status: 500, data: { message: "boom" } },
    });
    renderProbe(makeClient());
    await waitFor(() => expect(screen.getByText("error")).toBeInTheDocument());
  });

  it("keys the list by the active business scope", () => {
    expect(customerKeys.all).toEqual(["customers"]);
    expect(customerKeys.list()).toEqual(["customers", 1, "list"]);
  });

  it("fetchCustomersWithOfflineCache returns the wrapper shape for prefetch", async () => {
    mockedGet.mockResolvedValueOnce({
      data: [{ id: 3, name: "Nadia", phone: null, address: null }],
    } as never);
    const result = await fetchCustomersWithOfflineCache();
    // normalizeCustomer maps null phone/address to "" — existing API contract.
    expect(result).toEqual({
      data: [{ id: 3, name: "Nadia", phone: "", address: "" }],
      fromCache: false,
    });
  });
});
