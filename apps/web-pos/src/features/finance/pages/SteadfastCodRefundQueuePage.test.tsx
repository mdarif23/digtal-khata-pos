import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import { server } from "@/test/msw/server";
import { payoutQueryKey, type SteadfastCodRefund } from "../sslcommerzPayouts.api";
import * as payoutsApi from "../sslcommerzPayouts.api";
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

it("posts selected bank refunds and retries only the failed row", async () => {
  const originalSession = useSessionStore.getState();
  useSessionStore.setState({ businessId: 9, user: { id: 4 }, permissions: ["finance.reconcile.manage", "finance.journal.post"] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls = vi.fn();
  const posted = new Set<number>();
  const now = "2026-12-08T10:00:00Z";
  server.use(
    http.get("*/api/finance/steadfast-cod-refunds", () => {
      const rows = [18, 19, 20].filter((id) => !posted.has(id)).map((id) => ({
        lineId: id, saleId: id + 500, payoutId: 40, payoutReference: "PAYOUT-40", consignment: String(id + 9000),
        invoice: null, payoutPostedAt: now, payablePoisha: 8_000, restoredByReversal: false,
        approvedPoisha: 8_000, method: "bank", approvedRefundId: id + 80, refundClaimedBy: id === 20 ? 5 : 4,
        refundBankAccountId: 7, refundBankAccountName: "Main bank", status: "in_progress",
        outstandingSince: "2026-12-08", ageDays: 0, assigneeUserId: 4, assigneeName: "Finance",
        nextFollowUpDate: null, followUpCompletedAt: now, followUpCompletedBy: "Staff",
      }));
      return HttpResponse.json({ rows, page: 1, asOfDate: "2026-12-08", hasNext: false, count: rows.length, payablePoisha: rows.length * 8_000 });
    }),
    http.post("*/api/finance/steadfast-cod-refunds/bulk/post", async ({ request }) => {
      const body = await request.json() as { items: { lineId: number; payoutId: number; bankReference: string }[] };
      calls(body);
      return HttpResponse.json({ results: body.items.map(({ lineId, payoutId, bankReference }) => {
        const success = bankReference !== "ALREADY-USED";
        if (success) posted.add(lineId);
        return { lineId, payoutId, success, ...(success ? {} : { message: "Transfer reference already recorded." }) };
      }) });
    }),
  );
  try {
    const user = userEvent.setup();
    render(<QueryClientProvider client={client}><MemoryRouter><SteadfastCodRefundQueuePage /></MemoryRouter></QueryClientProvider>);
    expect(screen.queryByRole("combobox", { name: "Bulk refund action" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "Follow-up filter" }));
    await user.click(await screen.findByRole("option", { name: "Completed, awaiting payment" }));
    await user.click(await screen.findByRole("combobox", { name: "Bulk refund action" }));
    await user.click(await screen.findByRole("option", { name: "Post refund payments" }));
    expect(screen.getByRole("checkbox", { name: "Select refund for consignment 9020" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "Select all eligible refunds on this page" }));
    await user.click(screen.getByRole("button", { name: "Post refund payments (2)" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Post refund payments" }));
    const first = dialog.getByLabelText("Transfer reference for 9018");
    const second = dialog.getByLabelText("Transfer reference for 9019");
    const submit = dialog.getByRole("button", { name: "Post refund payments" });
    await user.type(first, "REF-18");
    await user.type(second, "ref-18");
    expect(submit).toBeDisabled();
    await user.click(dialog.getByRole("checkbox", { name: "I confirm the selected customers have been paid." }));
    expect(submit).toBeDisabled();
    await user.clear(second);
    await user.type(second, "ALREADY-USED");
    await user.click(submit);
    expect(await dialog.findByText("Transfer reference already recorded.")).toBeVisible();
    expect(dialog.queryByLabelText("Transfer reference for 9018")).not.toBeInTheDocument();
    await user.clear(second);
    await user.type(second, "REF-19");
    await user.click(dialog.getByRole("button", { name: "Post refund payments" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const firstItem = { payoutId: 40, lineId: 18, refundId: 98, method: "bank", bankReference: "REF-18" };
    const secondItem = { payoutId: 40, lineId: 19, refundId: 99, method: "bank", bankReference: "REF-19" };
    expect(calls.mock.calls).toEqual([
      [{ fundsPaid: true, items: [firstItem, { ...secondItem, bankReference: "ALREADY-USED" }] }],
      [{ fundsPaid: true, items: [secondItem] }],
    ]);
  } finally {
    cleanup();
    client.clear();
    useSessionStore.setState(originalSession);
  }
});

it("posts only matched confirmations and lets Finance download and re-import a rejected row", async () => {
  const originalSession = useSessionStore.getState();
  useSessionStore.setState({ businessId: 9, user: { id: 4 }, permissions: ["finance.reconcile.manage", "finance.journal.post"] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const csv = [
    "payout_id,line_id,refund_id,consignment_id,bank_account_id,amount_bdt,bank_reference",
    "40,18,98,9018,7,12.34,REF-18", "40,19,99,9019,7,15.00,REF-19", "40,20,100,9020,7,15.00,REF-20",
  ].join("\n");
  const file = new File([csv], "confirmations.csv", { type: "text/csv" });
  Object.defineProperty(file, "text", { value: async () => csv });
  const rejectedCsv = [
    csv.split("\n")[0] + ",source_record,rejection_status,rejection_reason",
    "40,19,99,9019,7,15.00,REF-19,3,mismatch,The CSV amount differs from the approved refund.",
  ].join("\n");
  const correctedCsv = rejectedCsv.replace(",15.00,", ",14.00,");
  const correctedFile = new File([correctedCsv], "corrected-confirmations.csv", { type: "text/csv" });
  Object.defineProperty(correctedFile, "text", { value: async () => correctedCsv });
  const download = vi.spyOn(payoutsApi, "downloadSteadfastRefundConfirmationRejections").mockImplementation(() => {});
  const calls = vi.fn();
  const previews = vi.fn();
  server.use(
    http.get("*/api/finance/steadfast-cod-refunds", () => HttpResponse.json({
      rows: [], page: 1, asOfDate: "2026-12-08", hasNext: false, count: 0, payablePoisha: 0,
    })),
    http.post("*/api/finance/steadfast-cod-refunds/bulk/bank-confirmations/preview", async ({ request }) => {
      const body = await request.json() as { csv: string };
      previews(body);
      if (body.csv === correctedCsv) return HttpResponse.json({ hasFileDuplicates: false, rejectedCsv: null, results: [
        { row: 2, consignment: "9019", bankReference: "REF-19", amountPoisha: 1400, status: "matched" },
      ] });
      return HttpResponse.json({ hasFileDuplicates: false, rejectedCsv, results: [
        { row: 2, consignment: "9018", bankReference: "REF-18", amountPoisha: 1234, status: "matched" },
        { row: 3, consignment: "9019", bankReference: "REF-19", amountPoisha: 1500, status: "mismatch",
          message: "The CSV amount differs from the approved refund." },
        { row: 4, consignment: "9020", bankReference: "REF-20", amountPoisha: 1500, status: "already_posted",
          message: "This transfer is already posted for this refund." },
      ] });
    }),
    http.post("*/api/finance/steadfast-cod-refunds/bulk/bank-confirmations", async ({ request }) => {
      const body = await request.json() as { csv: string };
      calls(body);
      return HttpResponse.json({ results: [
        body.csv === correctedCsv
          ? { row: 2, payoutId: 40, lineId: 19, consignment: "9019", bankReference: "REF-19", success: true }
          : { row: 2, payoutId: 40, lineId: 18, consignment: "9018", bankReference: "REF-18", success: true },
      ] });
    }),
  );
  try {
    const user = userEvent.setup();
    render(<QueryClientProvider client={client}><MemoryRouter><SteadfastCodRefundQueuePage /></MemoryRouter></QueryClientProvider>);
    expect(screen.queryByRole("button", { name: "Import bank confirmations" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "Follow-up filter" }));
    await user.click(await screen.findByRole("option", { name: "Completed, awaiting payment" }));
    await user.click(screen.getByRole("button", { name: "Import bank confirmations" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Import bank confirmations" }));
    await user.upload(dialog.getByLabelText("Bank confirmation CSV"), file);
    expect(dialog.queryByRole("button", { name: /Post matched refunds/ })).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Preview CSV" }));
    expect(await dialog.findByText("1 matched · 2 skipped")).toBeVisible();
    expect(dialog.getByText("Record 3 · Consignment 9019")).toBeVisible();
    expect(dialog.getByText(/differs from the approved refund/)).toBeVisible();
    expect(dialog.getByText("Already posted", { exact: true })).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "Download rejected rows CSV" }));
    expect(download).toHaveBeenCalledExactlyOnceWith(rejectedCsv);
    expect(previews).toHaveBeenCalledExactlyOnceWith({ csv });
    expect(calls).not.toHaveBeenCalled();
    const submit = dialog.getByRole("button", { name: "Post matched refunds (1)" });
    expect(submit).toBeDisabled();
    await user.click(dialog.getByRole("checkbox", { name: "I confirm these bank transfers were sent." }));
    await user.click(submit);
    expect(await dialog.findByText("1 recorded or already posted · 0 need review")).toBeVisible();
    expect(calls).toHaveBeenCalledExactlyOnceWith({ csv, records: [2], fundsPaid: true });
    await user.upload(dialog.getByLabelText("Bank confirmation CSV"), correctedFile);
    expect(dialog.queryByRole("button", { name: "Download rejected rows CSV" })).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Preview CSV" }));
    expect(await dialog.findByText("1 matched · 0 skipped")).toBeVisible();
    expect(dialog.getByText("Record 2 · Consignment 9019")).toBeVisible();
    expect(previews).toHaveBeenLastCalledWith({ csv: correctedCsv });
    const postCorrection = dialog.getByRole("button", { name: "Post matched refunds (1)" });
    expect(postCorrection).toBeDisabled();
    await user.click(dialog.getByRole("checkbox", { name: "I confirm these bank transfers were sent." }));
    await user.click(postCorrection);
    expect(await dialog.findByText("1 recorded or already posted · 0 need review")).toBeVisible();
    expect(calls).toHaveBeenLastCalledWith({ csv: correctedCsv, records: [2], fundsPaid: true });
  } finally {
    download.mockRestore();
    cleanup();
    client.clear();
    useSessionStore.setState(originalSession);
  }
});

it("filters history and opens the standard preview for a corrected batch CSV", async () => {
  const originalSession = useSessionStore.getState();
  useSessionStore.setState({ businessId: 9, user: { id: 4 }, permissions: ["finance.reconcile.manage", "finance.journal.post"] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const submittedAt = "2026-12-08T10:00:00Z";
  const exportHistory = vi.spyOn(payoutsApi, "exportSteadfastRefundConfirmationHistory").mockResolvedValue(undefined);
  const downloadRejections = vi.spyOn(payoutsApi, "downloadSteadfastRefundBatchRejections").mockResolvedValue(undefined);
  const listed = vi.fn();
  const correctedCsv = [
    "payout_id,line_id,refund_id,consignment_id,bank_account_id,amount_bdt,bank_reference,source_record,rejection_status,rejection_reason,source_batch_id",
    "40,19,99,9019,7,14.00,REF-19,3,rejected,The CSV amount differs from the approved refund.,120",
  ].join("\n");
  const previews = vi.fn();
  server.use(
    http.get("*/api/finance/steadfast-cod-refunds", () => HttpResponse.json({
      rows: [], page: 1, asOfDate: "2026-12-08", hasNext: false, count: 0, payablePoisha: 0,
    })),
    http.get("*/api/finance/steadfast-cod-refunds/bulk/bank-confirmations/history/staff", () =>
      HttpResponse.json([{ id: 7, name: "Finance Manager" }])),
    http.post("*/api/finance/steadfast-cod-refunds/bulk/bank-confirmations/preview", async ({ request }) => {
      previews(await request.json());
      return HttpResponse.json({ hasFileDuplicates: false, rejectedCsv: null, sourceBatchId: 120, results: [
        { row: 2, consignment: "9019", bankReference: "REF-19", amountPoisha: 1400, status: "matched" },
      ] });
    }),
    http.get("*/api/finance/steadfast-cod-refunds/bulk/bank-confirmations/history", ({ request }) => {
      const params = new URL(request.url).searchParams;
      listed(Object.fromEntries(params));
      if (params.get("page") === "2") return HttpResponse.json({ rows: [], hasNext: false });
      if (params.get("batchId") === "122") return HttpResponse.json({ hasNext: false, rows: [{
        id: 122, actorUserId: 7, actorName: "Finance Manager", submittedAt, sourceBatchId: 120, hasRejectedRows: false, review: [],
        outcomes: [{ row: 2, payoutId: 40, lineId: 21, refundId: 101, consignment: "9021", amountPoisha: 1700, status: "posted", journalId: 235 }],
      }] });
      if (params.get("outcome") === "needs_review") return HttpResponse.json({ hasNext: false, rows: [{
        id: 120, actorUserId: 7, actorName: "Finance Manager", submittedAt, sourceBatchId: null, hasRejectedRows: true,
        review: [{ row: 3, resolvedByBatchId: null }],
        outcomes: [{ row: 3, payoutId: 40, lineId: 19, refundId: 99, consignment: "9019", amountPoisha: 1500, status: "rejected",
          message: "The CSV amount differs from the approved refund." }],
      }] });
      return HttpResponse.json({ hasNext: true, rows: [{
        id: 120, actorUserId: 7, actorName: "Finance Manager", submittedAt, hasRejectedRows: true, sourceBatchId: null,
        review: [{ row: 3, resolvedByBatchId: null }, { row: 5, resolvedByBatchId: 122 }],
        outcomes: [
          { row: 2, payoutId: 40, lineId: 18, refundId: 98, consignment: "9018", amountPoisha: 1234, status: "posted", journalId: 234 },
          { row: 3, payoutId: 40, lineId: 19, refundId: 99, consignment: "9019", amountPoisha: 1500, status: "rejected",
            message: "The CSV amount differs from the approved refund." },
          { row: 4, payoutId: 40, lineId: 20, refundId: 100, consignment: "9020", amountPoisha: 1600, status: "duplicate",
            message: "This transfer is already posted for this refund." },
          { row: 5, payoutId: 40, lineId: 21, refundId: 101, consignment: "9021", amountPoisha: 1700, status: "rejected",
            message: "The bank account differs." },
        ],
      }] });
    }),
  );
  try {
    const user = userEvent.setup();
    render(<QueryClientProvider client={client}><MemoryRouter><SteadfastCodRefundQueuePage /></MemoryRouter></QueryClientProvider>);
    await user.click(screen.getByRole("button", { name: "Bank confirmation import history" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Bank confirmation import history" }));
    await user.click(await dialog.findByText(/Batch #120 · Finance Manager/));
    expect(dialog.getByRole("time")).toHaveAttribute("datetime", submittedAt);
    expect(dialog.getByText("1 posted · 2 rejected · 1 duplicate")).toBeVisible();
    expect(dialog.getByText("1 resolved · 1 still need review")).toBeVisible();
    expect(dialog.getByRole("button", { name: "Resolved in batch #122" })).toBeVisible();
    expect(dialog.getByRole("link", { name: "View refund · Journal #234" })).toBeVisible();
    expect(dialog.getByText("Skipped as duplicate")).toBeVisible();
    expect(dialog.getByText("The CSV amount differs from the approved refund.")).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "Download rejected rows CSV" }));
    await waitFor(() => expect(downloadRejections).toHaveBeenCalledWith(120, expect.anything()));
    await user.click(dialog.getByRole("button", { name: "Resolved in batch #122" }));
    await user.click(await dialog.findByText(/Batch #122 · Finance Manager/));
    await user.click(dialog.getByRole("button", { name: "Original batch #120" }));
    expect(await dialog.findByText(/Batch #120 · Finance Manager/)).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "Clear filters" }));
    await user.click(dialog.getByRole("button", { name: "Next" }));
    expect(await dialog.findByText("No bank confirmation batches on this page.")).toBeVisible();
    fireEvent.change(dialog.getByLabelText("From date"), { target: { value: "2026-12-09" } });
    fireEvent.change(dialog.getByLabelText("To date"), { target: { value: "2026-12-08" } });
    expect(dialog.getByRole("alert")).toHaveTextContent("Start date must be on or before end date.");
    expect(dialog.getByRole("button", { name: "Export CSV" })).toBeDisabled();
    fireEvent.change(dialog.getByLabelText("From date"), { target: { value: "2026-12-01" } });
    await user.click(dialog.getByRole("combobox", { name: "Staff" }));
    await user.click(await screen.findByRole("option", { name: "Finance Manager" }));
    await user.click(dialog.getByRole("combobox", { name: "Outcome" }));
    await user.click(await screen.findByRole("option", { name: "Skipped as duplicate" }));
    const filters = { from: "2026-12-01", to: "2026-12-08", actor: "7", outcome: "duplicate" };
    await waitFor(() => expect(listed).toHaveBeenLastCalledWith({ ...filters, page: "1" }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "Export CSV" })).toBeEnabled());
    await user.click(dialog.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(exportHistory).toHaveBeenCalledWith(filters, expect.anything()));
    await user.click(dialog.getByRole("combobox", { name: "Outcome" }));
    await user.click(await screen.findByRole("option", { name: "Needs Review" }));
    const reviewFilters = { ...filters, outcome: "needs_review" };
    await waitFor(() => expect(listed).toHaveBeenLastCalledWith({ ...reviewFilters, page: "1" }));
    await user.click(await dialog.findByText(/Batch #120 · Finance Manager/));
    expect(dialog.getByText("Record 3 · Consignment 9019")).toBeVisible();
    expect(dialog.queryByText("Record 5 · Consignment 9021")).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Export unresolved rows CSV" }));
    await waitFor(() => expect(exportHistory).toHaveBeenLastCalledWith(reviewFilters, expect.anything()));
    await user.click(dialog.getByRole("button", { name: "Clear filters" }));
    expect(dialog.getByLabelText("From date")).toHaveValue("");
    await user.click(await dialog.findByText(/Batch #120 · Finance Manager/));
    await user.click(dialog.getByRole("button", { name: "Import corrected CSV" }));
    const importer = within(await screen.findByRole("dialog", { name: "Import bank confirmations" }));
    const file = new File([correctedCsv], "corrected.csv", { type: "text/csv" });
    Object.defineProperty(file, "text", { value: async () => correctedCsv });
    await user.upload(importer.getByLabelText("Bank confirmation CSV"), file);
    await user.click(importer.getByRole("button", { name: "Preview CSV" }));
    expect(await importer.findByText("1 matched · 0 skipped")).toBeVisible();
    expect(importer.getByRole("button", { name: "Post matched refunds (1)" })).toBeDisabled();
    expect(previews).toHaveBeenCalledExactlyOnceWith({ csv: correctedCsv, sourceBatchId: 120 });
  } finally {
    downloadRejections.mockRestore();
    exportHistory.mockRestore();
    cleanup();
    client.clear();
    useSessionStore.setState(originalSession);
  }
});
