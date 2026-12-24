import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import { getCashPositionApi } from "../finance.api";
import { useCashPosition } from "./useFinance";

vi.mock("../finance.api", () => ({ getCashPositionApi: vi.fn() }));

it("fetches cash position again when the business or signed-in user changes", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  const original = useSessionStore.getState();
  const response = {
    asOf: "2026-12-11", openingDate: "2026-12-01", status: "recorded" as const,
    currency: "BDT", restrictedCash: "0.00", availableCash: "10.00", recordedCash: "10.00",
    accounts: [], clearing: [],
  };
  vi.mocked(getCashPositionApi)
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce({ ...response, recordedCash: "20.00" })
    .mockResolvedValueOnce({ ...response, recordedCash: "30.00" });

  useSessionStore.setState({ businessId: 1, user: { id: 1 } });
  const { result, unmount } = renderHook(useCashPosition, { wrapper: Wrapper });
  try {
    await waitFor(() => expect(result.current.data?.recordedCash).toBe("10.00"));
    act(() => useSessionStore.setState({ businessId: 2 }));
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.data?.recordedCash).toBe("20.00"));
    act(() => useSessionStore.setState({ user: { id: 2 } }));
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.data?.recordedCash).toBe("30.00"));
    expect(getCashPositionApi).toHaveBeenCalledTimes(3);
  } finally {
    unmount();
    useSessionStore.setState(original);
  }
});
