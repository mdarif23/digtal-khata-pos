import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import api from "@/api/axios";
import { PaymentAccountsPanel } from "./PaymentAccountsPanel";

vi.mock("@/api/axios", () => ({
  default: { get: vi.fn(), request: vi.fn() },
}));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}));

it("submits a completed transfer with a stable request ID when the same request is retried", async () => {
  vi.mocked(api.get).mockImplementation(async (path) => ({
    data: path === "/finance/payment-account-balances" ? {
      asOf: "2026-12-10",
      openingDate: "2026-12-01",
      sharedGlBalances: [],
      rows: [
        { id: 1, name: "Counter cash", type: "cash", isActive: true, recordedBalance: "125.00", attribution: "individual" },
        { id: 2, name: "Local bank", type: "bank", isActive: true, recordedBalance: "75.00", attribution: "individual" },
      ],
    } : { rows: [] },
  }));
  vi.mocked(api.request)
    .mockRejectedValueOnce(new Error("Connection interrupted"))
    .mockResolvedValueOnce({ data: { journalEntryId: 10 } });
  render(<QueryClientProvider client={new QueryClient()}><PaymentAccountsPanel /></QueryClientProvider>);
  const summary = await screen.findByText("Record completed transfer");
  const form = within(summary.parentElement!);
  fireEvent.click(summary);
  fireEvent.change(form.getByLabelText("From"), { target: { value: "1" } });
  fireEvent.change(form.getByLabelText("To"), { target: { value: "2" } });
  fireEvent.change(form.getByLabelText("Amount"), { target: { value: "25.15" } });
  fireEvent.change(form.getByLabelText("Transfer reference"), { target: { value: "Deposit slip 42" } });
  fireEvent.click(form.getByRole("button", { name: "Record transfer" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Connection interrupted");
  fireEvent.click(form.getByRole("button", { name: "Record transfer" }));
  await waitFor(() => expect(api.request).toHaveBeenCalledTimes(2));
  const [first, retry] = vi.mocked(api.request).mock.calls;
  expect(first?.[0]).toMatchObject({
    method: "post",
    url: "/finance/account-transfers",
    data: {
      fromAccountId: 1, toAccountId: 2, entryDate: "2026-12-10", amount: 25.15,
      reference: "Deposit slip 42", requestId: expect.any(String),
    },
  });
  expect(retry).toEqual(first);
  expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
});
