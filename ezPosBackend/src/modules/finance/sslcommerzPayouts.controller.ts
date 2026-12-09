import type { Request, Response } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { PayoutProvider } from "../../db/schema/sslcommerzPayouts.js";
import { getBusinessId } from "../../middleware/business.js";
import { safeCsvCell } from "../../utils/csv.js";
import { poishaToMoneyString } from "../../utils/money.js";
import { resolveRequestLocation } from "../../middleware/location.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { sendSafeError } from "../../utils/safeError.js";
import {
  bankTransferReference, DEPOSIT_HEADERS, exportSteadfastRefundConfirmationRejections, MAX_SETTLEMENT_CSV_CHARS, parseSteadfastRefundConfirmations,
  SETTLEMENT_HEADERS, STEADFAST_OFFSET_HEADERS, STEADFAST_PAYOUT_HEADERS,
} from "./sslcommerzSettlementCsv.js";
import { nativeSettlementMapping, normalizeNativeSettlement, readNativeSettlement } from "./sslcommerzNativeSettlement.js";
import { normalizeSteadfastPayout, steadfastNativeMapping, steadfastPayoutReference, suggestSteadfastPayoutMapping } from "./steadfastNativePayout.js";
import { postSteadfastReversal, setSteadfastReversalApproval } from "./steadfastPayoutReversals.js";
import { codRefundFollowUpWindows, codRefundQueueStatuses, listSteadfastCodRefundQueue } from "./steadfastCodRefundQueue.js";
import {
  completeAssignedSteadfastRefundFollowUp, getSteadfastRefundFollowUp, listSteadfastRefundStaff, updateSteadfastRefundFollowUp,
} from "./steadfastCodRefundFollowUps.js";
import {
  claimSteadfastCodRefund, importSteadfastRefundConfirmations, postSteadfastCodRefund, postSteadfastCodRefundReversal,
  previewSteadfastRefundConfirmations, releaseSteadfastCodRefund,
  setSteadfastCodRefundApproval, setSteadfastCodRefundReversalApproval,
} from "./steadfastCodRefunds.js";
import {
  exportRefundConfirmationBatchRejections, listRefundConfirmationHistory, listRefundConfirmationHistoryStaff,
  refundConfirmationHistoryCsv, refundConfirmationHistoryOutcomes,
} from "./steadfastRefundConfirmationHistory.js";
import {
  getPayout, importPayoutCsv, listPayoutBankAccounts, listPayouts,
  postPayout, rematchPayout, setPayoutApproval,
} from "./sslcommerzPayouts.service.js";

const importKind = z.enum(["settlement", "deposit"]);
const fileInput = z.object({
  kind: importKind,
  filename: z.string().trim().min(5).max(200).regex(/^[^/\\\x00-\x1f]+\.csv$/i),
  csv: z.string().min(1).max(MAX_SETTLEMENT_CSV_CHARS),
});

function positiveInt(value: unknown, max: number) {
  const parsed = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(max)).safeParse(value);
  if (!parsed.success) throw new BadRequestError("Invalid payout ID or page.");
  return parsed.data;
}

const refundMethod = z.enum(["cash", "bank"]);
const refundReason = z.string().trim().min(1).max(500);
const refundId = z.number().int().positive().max(2_147_483_647);
const positivePoisha = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const refundApprovalDetails = {
  approved: z.literal(true), reason: refundReason, previousRefundId: refundId.nullable(), expectedAmountPoisha: positivePoisha.optional(),
};
const refundApproval = z.union([
  z.strictObject({ approved: z.literal(false), refundId }),
  z.strictObject({ ...refundApprovalDetails, method: z.literal("cash") }),
  z.strictObject({ ...refundApprovalDetails, method: z.literal("bank"), bankAccountId: refundId }),
]);
const refundPayment = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("cash"), refundId }),
  z.strictObject({ method: z.literal("bank"), refundId, bankReference: bankTransferReference }),
]);

const bulkLine = { payoutId: refundId, lineId: refundId };
const bulkApprovalItem = z.strictObject({ ...bulkLine, previousRefundId: refundId.nullable(), expectedAmountPoisha: positivePoisha });
const bulkClaimItem = z.strictObject({ ...bulkLine, refundId, method: refundMethod });
const bulkPostItem = z.discriminatedUnion("method", [
  z.strictObject({ ...bulkLine, refundId, method: z.literal("cash") }),
  z.strictObject({ ...bulkLine, refundId, method: z.literal("bank"), bankReference: bankTransferReference }),
]);
const bulkApprovalMethod = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("cash"), reason: refundReason }),
  z.strictObject({ method: z.literal("bank"), reason: refundReason, bankAccountId: refundId }),
]);
const bulkRefund = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("approval"), approval: bulkApprovalMethod, items: z.array(bulkApprovalItem).min(1).max(25) }),
  z.strictObject({ action: z.literal("claim"), items: z.array(bulkClaimItem).min(1).max(25) }),
  z.strictObject({ action: z.literal("post"), fundsPaid: z.literal(true), items: z.array(bulkPostItem).min(1).max(25) }),
]).refine(({ items }) => new Set(items.map(({ lineId }) => lineId)).size === items.length);

async function processRefundBatch<Item extends { payoutId: number; lineId: number }>(
  items: Item[], run: (item: Item) => Promise<unknown>,
) {
  const results = [];
  // Each refund uses its usual transaction and business reconciliation lock.
  // A conflict on one row leaves the successful rows committed and retryable by ID.
  for (const item of items) {
    const { payoutId, lineId } = item;
    try {
      await run(item);
      results.push({ payoutId, lineId, success: true as const });
    } catch (error) {
      const expected = error instanceof BadRequestError || error instanceof ConflictError
        || error instanceof ForbiddenError || error instanceof NotFoundError;
      if (!expected) console.error("Bulk Steadfast refund failed", { payoutId, lineId, error });
      results.push({ payoutId, lineId, success: false as const,
        message: expected ? error.message : "Unable to update this refund. Refresh and check its status before retrying." });
    }
  }
  return results;
}

export async function changeCodRefundBatch(req: Request, res: Response, action: "approval" | "claim" | "post") {
  try {
    const parsed = bulkRefund.safeParse({ ...req.body, action });
    if (!parsed.success) throw new BadRequestError("Select up to 25 distinct refunds and provide the required approval or payment details.");
    const batch = parsed.data;
    const scope = { businessId: getBusinessId(req), actorUserId: req.user!.id, completedFollowUpOnly: true };
    let cashLocation: ReturnType<typeof resolveRequestLocation> | undefined;
    const getCashLocation = () => cashLocation ??= resolveRequestLocation(req);
    switch (batch.action) {
      case "approval":
        return res.json({ results: await processRefundBatch(batch.items, ({ payoutId, lineId, ...decision }) =>
          setSteadfastCodRefundApproval({ ...scope, payoutId, lineId }, { ...decision, approval: batch.approval })) });
      case "claim":
        return res.json({ results: await processRefundBatch(batch.items, async ({ payoutId, lineId, refundId: id, method }) =>
          claimSteadfastCodRefund({ ...scope, payoutId, lineId, refundId: id }, method,
            method === "cash" ? (await getCashLocation()).locationId : undefined)) });
      case "post":
        return res.json({ results: await processRefundBatch(batch.items, async ({ payoutId, lineId, refundId: id, ...payment }) =>
          postSteadfastCodRefund({ ...scope, payoutId, lineId, refundId: id }, payment.method === "bank" ? payment
            : { method: "cash", staffLocationId: (await getCashLocation()).locationId })) });
    }
  } catch (error) {
    return sendSafeError(res, error, "Unable to process these Steadfast COD refunds.");
  }
}

const refundConfirmationPreview = z.strictObject({
  csv: z.string().min(1).max(MAX_SETTLEMENT_CSV_CHARS),
  sourceBatchId: refundId.optional(),
});
const refundConfirmationFile = refundConfirmationPreview.extend({
  fundsPaid: z.literal(true),
  records: z.array(z.number().int().min(2).max(MAX_SETTLEMENT_CSV_CHARS + 1)).max(25).optional(),
});

export async function previewCodRefundConfirmations(req: Request, res: Response) {
  try {
    const parsed = refundConfirmationPreview.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Select a CSV of at most 60 KB.");
    const rows = parseSteadfastRefundConfirmations(parsed.data.csv, parsed.data.sourceBatchId);
    const results = await previewSteadfastRefundConfirmations(
      { businessId: getBusinessId(req), actorUserId: req.user!.id }, rows, parsed.data.sourceBatchId,
    );
    return res.json({
      results,
      hasFileDuplicates: rows.some(({ duplicate }) => duplicate !== null),
      sourceBatchId: rows[0]?.source?.batchId ?? null,
      rejectedCsv: exportSteadfastRefundConfirmationRejections(results),
    });
  } catch (error) {
    return sendSafeError(res, error, "Unable to preview the Steadfast COD refund confirmations.");
  }
}

export async function importCodRefundConfirmations(req: Request, res: Response) {
  try {
    const parsed = refundConfirmationFile.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Select a CSV of at most 60 KB and confirm the bank transfers were sent.");
    const rows = parseSteadfastRefundConfirmations(parsed.data.csv, parsed.data.sourceBatchId);
    const repeated = rows.find(({ duplicate }) => duplicate !== null);
    if (repeated) throw new BadRequestError(`CSV record ${repeated.row}: ${repeated.duplicate}`);
    const selected = new Set(parsed.data.records ?? rows.map(({ row }) => row));
    if (parsed.data.records && rows.filter(({ row }) => selected.has(row)).length !== parsed.data.records.length) {
      throw new BadRequestError("The selected records do not match the CSV. Preview the file again.");
    }
    const scope = { businessId: getBusinessId(req), actorUserId: req.user!.id };
    return res.json({ results: await importSteadfastRefundConfirmations(scope, rows, selected, parsed.data.sourceBatchId) });
  } catch (error) {
    return sendSafeError(res, error, "Unable to import the Steadfast COD refund confirmations.");
  }
}

const refundConfirmationHistoryQuery = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  actor: z.union([z.literal("former"), z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(refundId)]).optional(),
  outcome: z.enum(refundConfirmationHistoryOutcomes).optional(),
  format: z.literal("csv").optional(),
  batchId: z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(refundId).optional(),
});

export async function listCodRefundConfirmationImports(req: Request, res: Response) {
  try {
    const parsed = refundConfirmationHistoryQuery.safeParse(req.query);
    if (!parsed.success) throw new BadRequestError("Invalid import history filters.");
    const { format, ...filters } = parsed.data;
    if (filters.from && filters.to && filters.from > filters.to) throw new BadRequestError("Start date must be on or before end date.");
    const page = format === "csv" ? null : positiveInt(req.query.page ?? "1", 10_000);
    const history = await listRefundConfirmationHistory(getBusinessId(req), page, filters);
    if (format !== "csv") return res.json(history);
    const needsReview = filters.outcome === "needs_review";
    const filename = needsReview ? "steadfast-bank-confirmations-needs-review.csv" : "steadfast-bank-confirmation-history.csv";
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.type("text/csv").send(refundConfirmationHistoryCsv(history.rows, needsReview));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load Steadfast COD bank confirmation import history.");
  }
}

export async function listCodRefundConfirmationImportStaff(req: Request, res: Response) {
  try {
    return res.json(await listRefundConfirmationHistoryStaff(getBusinessId(req)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load Steadfast COD bank confirmation import staff.");
  }
}

export async function exportCodRefundConfirmationImportRejections(req: Request, res: Response) {
  try {
    const batchId = positiveInt(req.params.batchId, 2_147_483_647);
    const csv = await exportRefundConfirmationBatchRejections(getBusinessId(req), batchId);
    res.setHeader("Content-Disposition", `attachment; filename="steadfast-refund-batch-${batchId}-rejected.csv"`);
    return res.type("text/csv").send(`\uFEFF${csv}`);
  } catch (error) {
    return sendSafeError(res, error, "Unable to export rejected Steadfast COD bank confirmation rows.");
  }
}

export async function changeCodRefund(req: Request, res: Response, action: "approval" | "claim" | "release" | "post" | "reversal/approval" | "reversal/post") {
  try {
    const input = {
      businessId: getBusinessId(req), actorUserId: req.user!.id,
      payoutId: positiveInt(req.params.id, 2_147_483_647),
      lineId: positiveInt(req.params.lineId, 2_147_483_647),
    };
    switch (action) {
      case "approval": {
        const parsed = refundApproval.safeParse(req.body);
        if (!parsed.success) throw new BadRequestError("Choose a refund method and enter a reason.");
        await setSteadfastCodRefundApproval(input, parsed.data.approved
          ? { approval: parsed.data, previousRefundId: parsed.data.previousRefundId, expectedAmountPoisha: parsed.data.expectedAmountPoisha }
          : { refundId: parsed.data.refundId });
        break;
      }
      case "claim": {
        const parsed = z.strictObject({ method: refundMethod, refundId }).safeParse(req.body);
        if (!parsed.success) throw new BadRequestError("Choose the approved refund method.");
        const location = parsed.data.method === "cash" ? await resolveRequestLocation(req) : undefined;
        await claimSteadfastCodRefund({ ...input, refundId: parsed.data.refundId }, parsed.data.method, location?.locationId);
        break;
      }
      case "release": {
        const parsed = z.strictObject({ unpaid: z.literal(true), refundId }).safeParse(req.body);
        if (!parsed.success) {
          throw new BadRequestError("Confirm that the customer has not been paid before releasing the claim.");
        }
        await releaseSteadfastCodRefund({ ...input, refundId: parsed.data.refundId });
        break;
      }
      case "post": {
        const parsed = refundPayment.safeParse(req.body);
        if (!parsed.success) throw new BadRequestError("Enter the refund method and, for bank transfers, the transfer reference.");
        await postSteadfastCodRefund({ ...input, refundId: parsed.data.refundId }, parsed.data.method === "bank" ? parsed.data
          : { method: "cash", staffLocationId: (await resolveRequestLocation(req)).locationId });
        break;
      }
      case "reversal/approval": {
        const parsed = z.discriminatedUnion("approved", [
          z.strictObject({ approved: z.literal(false), refundId, recoveryId: refundId }),
          z.strictObject({
            approved: z.literal(true), refundId, entryDate: z.iso.date(), reason: refundReason,
            amountPoisha: positivePoisha,
            recoveryReference: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9 ._/-]+$/),
          }),
        ]).safeParse(req.body);
        if (!parsed.success) throw new BadRequestError("Enter the returned amount, return reference, reversal date and reason.");
        await setSteadfastCodRefundReversalApproval({ ...input, refundId: parsed.data.refundId }, parsed.data.approved
          ? { approval: parsed.data } : { recoveryId: parsed.data.recoveryId });
        break;
      }
      case "reversal/post": {
        const parsed = z.strictObject({ refundId, recoveryId: refundId, method: refundMethod, fundsRecovered: z.literal(true) }).safeParse(req.body);
        if (!parsed.success) throw new BadRequestError("Confirm receipt of the approved returned amount.");
        const location = parsed.data.method === "cash" ? await resolveRequestLocation(req) : undefined;
        await postSteadfastCodRefundReversal({ ...input, refundId: parsed.data.refundId }, parsed.data.recoveryId, parsed.data.method, location?.locationId);
        break;
      }
    }
    return res.json(await getPayout(input.businessId, input.payoutId, "steadfast"));
  } catch (error) {
    return sendSafeError(res, error, "Unable to update the customer COD refund.");
  }
}

export async function setReversalApproval(req: Request, res: Response) {
  try {
    const parsed = z.discriminatedUnion("approved", [
      z.strictObject({ approved: z.literal(false) }),
      z.strictObject({ approved: z.literal(true), entryDate: z.iso.date(), reason: z.string().trim().min(1).max(500) }),
    ]).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Enter a reversal date and a reason.");
    const businessId = getBusinessId(req);
    const id = positiveInt(req.params.id, 2_147_483_647);
    await setSteadfastReversalApproval(businessId, id, req.user!.id, parsed.data.approved ? {
      entryDate: parsed.data.entryDate, reason: parsed.data.reason,
    } : null);
    return res.json(await getPayout(businessId, id, "steadfast"));
  } catch (error) {
    return sendSafeError(res, error, "Unable to change the reversal approval.");
  }
}

export async function postReversal(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const id = positiveInt(req.params.id, 2_147_483_647);
    await postSteadfastReversal(businessId, id, req.user!.id);
    return res.json(await getPayout(businessId, id, "steadfast"));
  } catch (error) {
    return sendSafeError(res, error, "Unable to post the remittance reversal.");
  }
}

export async function list(req: Request, res: Response, provider: PayoutProvider) {
  try {
    return res.json(await listPayouts(getBusinessId(req), positiveInt(req.query.page ?? "1", 10_000), provider));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load payouts.");
  }
}

export async function listCodRefundQueue(req: Request, res: Response) {
  return sendCodRefundQueue(req, res);
}

export async function listMyCodRefundQueue(req: Request, res: Response) {
  return sendCodRefundQueue(req, res, req.user!.id);
}

async function sendCodRefundQueue(req: Request, res: Response, assigneeUserId?: number) {
  try {
    const parsed = z.object({
      status: z.enum(codRefundQueueStatuses).optional(),
      minAgeDays: z.string().regex(/^\d{1,5}$/).transform(Number).pipe(z.number().max(36_500)).optional(),
      followUp: z.enum(codRefundFollowUpWindows).optional(),
      format: z.literal("csv").optional(),
    }).safeParse(req.query);
    if (!parsed.success) throw new BadRequestError("Choose valid refund queue filters.");
    const { format, ...filters } = parsed.data;
    if ((format === "csv" || filters.followUp === "completed") && !callerHasPermission(req, "finance.reconcile.manage")) {
      throw new ForbiddenError(format === "csv" ? "Finance access is required to export refunds." : "Finance access is required for the completed follow-ups filter.");
    }
    const page = format === "csv" ? null : positiveInt(req.query.page ?? "1", 10_000);
    const queue = await listSteadfastCodRefundQueue(getBusinessId(req), page, filters, assigneeUserId);
    if (assigneeUserId !== undefined) res.setHeader("Cache-Control", "private, no-store");
    if (format !== "csv") return res.json(queue);

    const rows = [
      ["Sale ID", "Payout reference", "Consignment", "Merchant invoice", "Status", "Payable (BDT)", "Approved (BDT)",
        "Refund method", "Restored by reversal", "Outstanding since", "Age (days)", "As of date", "Assigned to", "Next follow-up",
        "Follow-up completed by", "Follow-up completed at"],
      ...queue.rows.map((row) => [
        row.saleId, row.payoutReference, row.consignment, row.invoice, row.status,
        poishaToMoneyString(row.payablePoisha), row.approvedPoisha === null ? null : poishaToMoneyString(row.approvedPoisha),
        row.method, row.restoredByReversal ? "Yes" : "No", row.outstandingSince, row.ageDays, queue.asOfDate,
        row.assigneeName, row.nextFollowUpDate, row.followUpCompletedBy, row.followUpCompletedAt?.toISOString(),
      ]),
    ];
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="steadfast-cod-refunds-${queue.asOfDate}.csv"`);
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(`\uFEFF${rows.map((row) => row.map(safeCsvCell).join(",")).join("\r\n")}`);
  } catch (error) {
    return sendSafeError(res, error, "Unable to load outstanding Steadfast COD refunds.");
  }
}

export async function listCodRefundStaff(req: Request, res: Response) {
  try {
    return res.json(await listSteadfastRefundStaff(getBusinessId(req)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load staff for this business.");
  }
}

export async function getCodRefundFollowUp(req: Request, res: Response) {
  return sendCodRefundFollowUp(req, res);
}

export async function getMyCodRefundFollowUp(req: Request, res: Response) {
  return sendCodRefundFollowUp(req, res, req.user!.id);
}

async function sendCodRefundFollowUp(req: Request, res: Response, assignedToUserId?: number) {
  try {
    const lineId = positiveInt(req.params.lineId, 2_147_483_647);
    const beforeNoteId = req.query.beforeNoteId === undefined ? undefined : positiveInt(req.query.beforeNoteId, 2_147_483_647);
    const detail = await getSteadfastRefundFollowUp(getBusinessId(req), lineId, beforeNoteId, assignedToUserId);
    if (assignedToUserId !== undefined) res.setHeader("Cache-Control", "private, no-store");
    return res.json(detail);
  } catch (error) {
    return sendSafeError(res, error, "Unable to load this refund follow-up.");
  }
}

const followUpFields = {
  version: z.number().int().min(0).max(2_147_483_647),
  note: z.string().trim().min(1).max(2000).optional(),
};

export async function updateCodRefundFollowUp(req: Request, res: Response) {
  try {
    const parsed = z.strictObject({
      ...followUpFields,
      assigneeUserId: refundId.nullable(),
      nextFollowUpDate: z.iso.date().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Enter a valid assignee, follow-up date, and note of at most 2,000 characters.");
    const businessId = getBusinessId(req);
    const lineId = positiveInt(req.params.lineId, 2_147_483_647);
    return res.json(await updateSteadfastRefundFollowUp(businessId, lineId, req.user!.id, { scope: "finance", ...parsed.data }));
  } catch (error) {
    return sendSafeError(res, error, "Unable to save this refund follow-up.");
  }
}

export async function updateMyCodRefundFollowUp(req: Request, res: Response) {
  try {
    const parsed = z.strictObject({
      ...followUpFields,
      nextFollowUpDate: z.iso.date().optional(),
    }).refine(({ note, nextFollowUpDate }) => note !== undefined || nextFollowUpDate !== undefined).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Enter a follow-up date or a note of at most 2,000 characters.");
    const businessId = getBusinessId(req);
    const lineId = positiveInt(req.params.lineId, 2_147_483_647);
    const detail = await updateSteadfastRefundFollowUp(businessId, lineId, req.user!.id, { scope: "assigned", ...parsed.data });
    res.setHeader("Cache-Control", "private, no-store");
    return res.json(detail);
  } catch (error) {
    return sendSafeError(res, error, "Unable to save this refund follow-up.");
  }
}

export async function completeMyCodRefundFollowUp(req: Request, res: Response) {
  try {
    const parsed = z.strictObject(followUpFields).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Provide the current follow-up version and an optional note of at most 2,000 characters.");
    const lineId = positiveInt(req.params.lineId, 2_147_483_647);
    const detail = await completeAssignedSteadfastRefundFollowUp(getBusinessId(req), lineId, req.user!.id, parsed.data);
    res.setHeader("Cache-Control", "private, no-store");
    return res.json(detail);
  } catch (error) {
    return sendSafeError(res, error, "Unable to complete this refund follow-up.");
  }
}

export async function detail(req: Request, res: Response, provider: PayoutProvider) {
  try {
    return res.json(await getPayout(getBusinessId(req), positiveInt(req.params.id, 2_147_483_647), provider));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load the payout.");
  }
}

export async function importCsv(req: Request, res: Response, provider: PayoutProvider) {
  try {
    const parsed = fileInput.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Select a settlement or merchant deposit CSV of at most 60,000 characters.");
    const result = await importPayoutCsv({
      ...parsed.data, provider, businessId: getBusinessId(req), actorUserId: req.user!.id,
    });
    return res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    return sendSafeError(res, error, "Unable to import the payout file.");
  }
}

export async function importNativeSettlement(req: Request, res: Response, provider: PayoutProvider) {
  try {
    const options = z.object({
      filename: z.string().trim().max(200).regex(/^[^/\\\x00-\x1f]+\.(csv|xlsx)$/i),
      worksheet: z.string().min(1).max(31).optional(),
      headerRow: z.coerce.number().int().min(1).max(100).default(1),
      lastRow: z.coerce.number().int().min(2).max(100_000).optional(),
      mapping: z.string().max(2400).optional(),
      payoutReference: steadfastPayoutReference.optional(),
    }).safeParse(req.query);
    if (!options.success || !Buffer.isBuffer(req.body)) throw new BadRequestError("Select a CSV or XLSX settlement file and a valid header row.");
    const { filename, worksheet, headerRow, lastRow, payoutReference } = options.data;
    const sheet = await readNativeSettlement(req.body, filename, headerRow, worksheet);
    if (options.data.mapping === undefined) {
      return res.json({
        headers: sheet.headers, worksheet: sheet.worksheet, worksheets: sheet.availableWorksheets,
        ...(provider === "steadfast" && { suggestedMapping: suggestSteadfastPayoutMapping(sheet.headers) }),
      });
    }
    let value: unknown;
    try { value = JSON.parse(options.data.mapping); }
    catch { throw new BadRequestError("Invalid settlement column mapping."); }
    let csv: string;
    if (provider === "steadfast") {
      const mapping = steadfastNativeMapping.safeParse(value);
      if (!mapping.success) throw new BadRequestError("Map the Steadfast report columns before importing.");
      csv = normalizeSteadfastPayout(sheet, mapping.data, payoutReference, lastRow);
    } else {
      const mapping = nativeSettlementMapping.safeParse(value);
      if (!mapping.success) throw new BadRequestError("Map the report columns before importing.");
      csv = normalizeNativeSettlement(sheet, mapping.data, lastRow);
    }
    const result = await importPayoutCsv({
      businessId: getBusinessId(req), actorUserId: req.user!.id, provider, kind: "settlement", filename, csv,
      nativeFileHash: createHash("sha256").update(req.body).digest("hex"),
    });
    return res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    return sendSafeError(res, error, "Unable to import the settlement report.");
  }
}

export async function rematch(req: Request, res: Response, provider: PayoutProvider) {
  try {
    return res.json(await rematchPayout(getBusinessId(req), positiveInt(req.params.id, 2_147_483_647), req.user!.id, provider));
  } catch (error) {
    return sendSafeError(res, error, "Unable to rematch the payout.");
  }
}

export async function setApproval(req: Request, res: Response, provider: PayoutProvider) {
  try {
    const parsed = z.union([
      z.strictObject({ approved: z.literal(false) }),
      z.strictObject({ approved: z.literal(true), nonBank: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("zero_net"), settlementDate: z.iso.date() }),
        z.strictObject({ kind: z.literal("carry_forward"), settlementDate: z.iso.date(), reference: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,119}$/) }),
      ]).optional() }),
    ]).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Enter a valid settlement date and provider reference when required.");
    return res.json(await setPayoutApproval(
      getBusinessId(req), positiveInt(req.params.id, 2_147_483_647), req.user!.id, parsed.data.approved, provider,
      parsed.data.approved ? parsed.data.nonBank : undefined,
    ));
  } catch (error) {
    return sendSafeError(res, error, "Unable to change the payout approval.");
  }
}

export async function postingAccounts(req: Request, res: Response) {
  try {
    return res.json(await listPayoutBankAccounts(getBusinessId(req)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load bank accounts for payout posting.");
  }
}

export async function post(req: Request, res: Response, provider: PayoutProvider) {
  try {
    const id = z.number().int().positive().max(2_147_483_647);
    const parsed = z.union([
      z.strictObject({ bankAccountId: id }),
      z.strictObject({ deposits: z.array(z.object({ depositId: id, bankAccountId: id })).max(500) }),
    ]).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Select a bank account for each bank movement.");
    return res.json(await postPayout(
      getBusinessId(req), positiveInt(req.params.id, 2_147_483_647), "deposits" in parsed.data ? parsed.data.deposits : parsed.data.bankAccountId, req.user!.id, provider,
    ));
  } catch (error) {
    return sendSafeError(res, error, "Unable to post the payout.");
  }
}

export function template(req: Request, res: Response, provider: PayoutProvider) {
  const kind = importKind.safeParse(req.params.kind);
  if (!kind.success) return res.sendStatus(404);
  const rows = provider === "steadfast" ? kind.data === "settlement" ? [
    [...STEADFAST_PAYOUT_HEADERS, ...STEADFAST_OFFSET_HEADERS].join(","),
    "SFC-001,12345678,EZ-5-15-abcd123456,1000.00,70.00,BDT,,",
    "SFC-001,12345679,EZ-5-16-123456abcd,500.00,60.00,BDT,,",
    "SFC-002,12345680,EZ-5-17-abcd123456,0.00,45.00,BDT,,",
  ] : [
    DEPOSIT_HEADERS.join(","),
    "SFC-001,BANK-001,1370.00,2026-12-08,BDT",
    "SFC-002,DEBIT-001,-45.00,2026-12-08,BDT",
  ] : kind.data === "settlement" ? [
    SETTLEMENT_HEADERS.join(","),
    "PAYOUT-001,payment,BANK-TXN-001,1000.00,15.00,BDT,",
    "PAYOUT-001,refund,REFUND-001,100.00,0.00,BDT,",
    "PAYOUT-001,fee,FEE-001,0.00,5.00,BDT,",
    "PAYOUT-001,adjustment_debit,ADJ-001,20.00,0.00,BDT,",
    "PAYOUT-001,adjustment_credit,ADJ-002,10.00,0.00,BDT,",
    "PAYOUT-001,chargeback,CB-001,50.00,0.00,BDT,BANK-TXN-001",
    "PAYOUT-001,chargeback_reversal,CB-REV-001,25.00,0.00,BDT,CB-001",
    "PAYOUT-002,adjustment_debit,ADJ-003,45.00,0.00,BDT,",
  ] : [
    DEPOSIT_HEADERS.join(","),
    "PAYOUT-001,DEPOSIT-001,500.00,2026-12-07,BDT",
    "PAYOUT-001,DEPOSIT-002,345.00,2026-12-08,BDT",
    "PAYOUT-002,DEBIT-001,-45.00,2026-12-08,BDT",
  ];
  return res.attachment(`${provider}-${kind.data}-template.csv`).type("text/csv").send(rows.join("\r\n") + "\r\n");
}
