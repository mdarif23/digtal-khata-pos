import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import { server } from "@/test/msw/server";
import { payoutQueryKey, type SteadfastCodRefund } from "../sslcommerzPayouts.api";
import SteadfastCodRefundQueuePage from "./SteadfastCodRefundQueuePage";

it("approves, claims, and records a refund from the completed queue using the remittance endpoints", async () => {
  const originalSession = useSessionStore.getState();
  useSessionStore.setState({ businessId: 9, user: { id: 4 }, permissions: ["finance.reconcile.manage", "finance.journal.post"] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  const now = "2026-12-08T10:00:00Z";
  let attempt: SteadfastCodRefund | null = null;
  const calls = vi.fn();
  const payout = () => ({
    id: 20, reference: "PAYOUT-20", completedAt: now, reversal: null, journal: { status: "posted" },
    lines: [{
      id: 18, saleId: 8, reference: "1234", grossPoisha: 8_000, unexpectedCod: true,
      codRefund: attempt, codRefundPayablePoisha: attempt?.postedAt ? 0 : 8_000,
    }],
  });
  const cachedPayout = payout();
  client.setQueryData([...payoutQueryKey("steadfast"), "detail", 20], {
    ...cachedPayout, lines: cachedPayout.lines.map((line) => ({ ...line, codRefundPayablePoisha: 9_000 })),
  });
  server.use(
    http.get("*/api/finance/steadfast-cod-refunds", () => {
      const rows = attempt?.postedAt ? [] : [{
        lineId: 18, saleId: 8, payoutId: 20, payoutReference: "PAYOUT-20", consignment: "1234",
        invoice: null, payoutPostedAt: now, payablePoisha: 8_000, restoredByReversal: false,
        approvedPoisha: attempt?.amountPoisha ?? null, method: attempt?.method ?? null,
        status: attempt?.claimedAt ? "in_progress" : attempt ? "approved" : "needs_approval",
        outstandingSince: "2026-12-08", ageDays: 0, assigneeUserId: 4, assigneeName: "Finance",
        nextFollowUpDate: null, followUpCompletedAt: now, followUpCompletedBy: "Staff",
      }];
      return HttpResponse.json({ rows, page: 1, asOfDate: "2026-12-08", hasNext: false, count: rows.length, payablePoisha: rows.length * 8_000 });
    }),
    http.get("*/api/finance/steadfast-payouts/20", () => HttpResponse.json(payout())),
    http.post("*/api/finance/steadfast-payouts/20/lines/18/refund/:action", async ({ params, request }) => {
      calls(params.action, await request.json());
      if (params.action === "approval") {
        attempt = {
          id: 32, amountPoisha: 8_000, method: "cash", reason: "Customer confirmed",
          bankAccountId: null, bankAccountName: null, bankReference: null, approvedAt: now, approvedBy: 4,
          claimedAt: null, claimedBy: null, postedAt: null, journalId: null, journalEntryNo: null, journalEntryDate: null,
          reversedPoisha: 0, reversalPostedAt: null, recoveries: [],
        };
      } else if (params.action === "claim" && attempt) {
        attempt = { ...attempt, claimedAt: now, claimedBy: 4 };
      } else if (params.action === "post" && attempt) {
        attempt = { ...attempt, postedAt: now, journalId: 41, journalEntryNo: "JE-0041", journalEntryDate: "2026-12-08" };
      }
      return HttpResponse.json(payout());
    }),
  );
  try {
    const user = userEvent.setup();
    render(<QueryClientProvider client={client}><MemoryRouter><SteadfastCodRefundQueuePage /></MemoryRouter></QueryClientProvider>);
    await user.click(screen.getByRole("combobox", { name: "Follow-up filter" }));
    await user.click(await screen.findByRole("option", { name: "Completed, awaiting payment" }));
    await user.click(await screen.findByRole("button", { name: "Process refund" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Process refund" }));
    await user.type(await dialog.findByLabelText("Approval reason"), "Customer confirmed");
    await user.click(dialog.getByRole("button", { name: "Approve refund" }));
    await user.click(await dialog.findByRole("button", { name: "Start refund" }));
    await user.click(await dialog.findByRole("button", { name: "Record refund payment" }));
    expect(await dialog.findByText("This refund has no outstanding balance.")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Process refund" })).not.toBeInTheDocument());
    expect(calls.mock.calls).toEqual([
      ["approval", { approved: true, method: "cash", previousRefundId: null, reason: "Customer confirmed", expectedAmountPoisha: 8_000 }],
      ["claim", { method: "cash", refundId: 32 }],
      ["post", { method: "cash", refundId: 32 }],
    ]);
  } finally {
    cleanup();
    client.clear();
    useSessionStore.setState(originalSession);
  }
});
