import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useSupplierSelection } from "./public/selection";
import { getSuppliersApi } from "./contact.api";
import { useContactStore } from "./useContactStore";

vi.mock("./contact.api", () => ({ getSuppliersApi: vi.fn() }));

it("exposes supplier lookup without giving procurement the contact store's write actions", async () => {
  const before = useContactStore.getState();
  const rows = [{ id: 3, name: "Market Shop B", phone: null, email: null, address: null, status: "active" }];
  vi.mocked(getSuppliersApi).mockResolvedValueOnce(rows);
  const { result, unmount } = renderHook(useSupplierSelection);
  try {
    const load = result.current.getSuppliers;
    await act(async () => { await load(); });
    expect(result.current).toEqual({ suppliers: rows, getSuppliers: load });
  } finally {
    unmount();
    useContactStore.setState(before, true);
  }
});
