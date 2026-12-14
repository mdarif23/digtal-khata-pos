import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { purchaseWriteRequests } from "../../db/schema/purchaseWriteRequests.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError } from "../../utils/handleError.js";
import type { DbTransaction } from "./purchase.types.js";

type RequestScope = {
  businessId: number;
  locationId: number | null;
  actorUserId: number | null;
  operation: typeof purchaseWriteRequests.$inferInsert.operation;
  storeTx?:DbTransaction;
};

export function runPurchaseWrite<T extends object>(
  scope: RequestScope,
  idempotencyKey: string | undefined,
  payload: object,
  write: (tx: DbTransaction) => Promise<{ purchaseId: number; value: T }>,
) {
  const requestKey = idempotencyKey?.toLowerCase();
  // Serialize parsed Dates as ISO strings before the canonical hash sorts keys.
  const requestHash = requestKey ? sha256OfJson(JSON.parse(JSON.stringify({
    locationId: scope.locationId,
    actorUserId: scope.actorUserId,
    payload,
  }))) : null;

  return (scope.storeTx??db).transaction(async (tx) => {
    const { businessId, operation } = scope;
    if (!requestKey || !requestHash) {
      return { value: (await write(tx)).value, replayed: false };
    }

    // Serialize identical submissions before any locks on purchases or stock.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`purchase-write:${operation}`}), hashtext(${`${businessId}:${requestKey}`}))`);
    const [saved] = await tx.select({
      requestHash: purchaseWriteRequests.requestHash,
      value: purchaseWriteRequests.responseSnapshot,
    }).from(purchaseWriteRequests).where(and(
      eq(purchaseWriteRequests.businessId, businessId),
      eq(purchaseWriteRequests.operation, operation),
      eq(purchaseWriteRequests.requestKey, requestKey),
    ));
    if (saved) {
      if (saved.requestHash !== requestHash) {
        throw new ConflictError("This request key was already used with different purchase details.", "PURCHASE_REQUEST_CONFLICT");
      }
      return { value: saved.value as T, replayed: true };
    }

    const { purchaseId, value } = await write(tx);
    await tx.insert(purchaseWriteRequests).values({
      businessId, operation, requestKey, requestHash, purchaseId, responseSnapshot: value,
    });
    return { value, replayed: false };
  });
}
