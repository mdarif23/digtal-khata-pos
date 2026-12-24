import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { commissionActionBatches, commissionEntries } from "../../db/schema/commission.js";
import { sales } from "../../db/schema/sales.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import type { Tx } from "../../services/audit.js";
import { transitionEntryInTx } from "./commission.service.js";
import { settleCommissionInTx, type CommissionPaymentInput } from "./commission.finance.js";

function itemKey(batchKey: string, id: number) {
  const key = createHash("sha256").update(`${batchKey}:${id}`).digest("hex");
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20, 32)}`;
}

function runBatch(
  businessId: number, actorUserId: number, clientKey: string, request: object,
  entryIds: number[], scope: number[] | null, operation: (tx: Tx) => Promise<number[]>,
) {
  return db.transaction(async (tx) => {
    const requestHash = sha256OfJson({ actorUserId, request });
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`commission-batch:${businessId}:${clientKey}`},0))`);
    const [prior] = await tx.select().from(commissionActionBatches).where(and(
      eq(commissionActionBatches.businessId, businessId), eq(commissionActionBatches.clientKey, clientKey),
    ));
    if (prior) {
      if (requestHash !== prior.requestHash) throw new ConflictError("This batch key was used for a different request.");
      if (scope !== null) {
        const entries = await tx.select({ locationId: sales.locationId }).from(commissionEntries)
          .innerJoin(sales, and(eq(sales.id, commissionEntries.saleId), eq(sales.businessId, businessId)))
          .where(and(eq(commissionEntries.businessId, businessId), inArray(commissionEntries.id, entryIds)));
        if (entries.length !== entryIds.length) throw new NotFoundError("A commission entry is unavailable.");
        for (const entry of entries) assertLocationInScope(entry.locationId, scope);
      }
      return prior.resultIds;
    }
    const resultIds = await operation(tx);
    await tx.insert(commissionActionBatches).values({ businessId, clientKey, requestHash, resultIds });
    return resultIds;
  });
}

export function approveCommissionBatch(
  businessId: number, actorUserId: number, scope: number[] | null,
  input: { clientKey: string; entryIds: number[]; dueOn?: string | undefined; reason?: string | undefined },
) {
  const ids = input.entryIds.toSorted((a, b) => a - b);
  return runBatch(businessId, actorUserId, input.clientKey, { action: "approve", ...input, entryIds: ids }, ids, scope, async (tx) => {
    for (const id of ids) await transitionEntryInTx(tx, businessId, actorUserId, id, "approved", input.reason, scope, input.dueOn);
    return ids;
  });
}

export function settleCommissionBatch(
  businessId: number, actorUserId: number, scope: number[] | null,
  input: Omit<CommissionPaymentInput, "amount"> & { allocations: { entryId: number; amount: number }[] },
) {
  const allocations = input.allocations.toSorted((a, b) => a.entryId - b.entryId);
  return runBatch(businessId, actorUserId, input.clientKey, { action: "settle", ...input, allocations },
    allocations.map(({ entryId }) => entryId), scope, async (tx) => {
    const ids: number[] = [];
    for (const { entryId, amount } of allocations) {
      const row = await settleCommissionInTx(tx, businessId, actorUserId, entryId, scope, {
        method: input.method, paymentAccountId: input.paymentAccountId, reference: input.reference,
        settledOn: input.settledOn, amount, clientKey: itemKey(input.clientKey, entryId),
      });
      ids.push(row.id);
    }
    return ids;
  });
}
