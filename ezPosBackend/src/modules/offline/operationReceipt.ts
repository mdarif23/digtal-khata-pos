import { sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db } from "../../db/schema/index.js";
import type { DbLike, Tx } from "../../services/audit.js";
import { storeIdentity } from "../../store/runtime.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError } from "../../utils/handleError.js";
import type { OfflineOp, OfflineOpResult } from "./offline.service.js";

type Scope = { businessId: number; locationId: number; userId: number; terminalId: number };
const id = z.number().int().positive();
const resultSchema = z.strictObject({
  opId: z.string(), status: z.enum(["applied", "duplicate"]),
  saleId: id.optional(), invoiceNumber: z.string().min(1).optional(),
  customerId: id.optional(), sessionId: id.optional(), refundId: id.optional(),
  adopted: z.literal(true).optional(),
  conflictId: id.optional(), conflictMessage: z.string().optional(),
});

export class AcceptedOperation extends Error {
  constructor(readonly result: OfflineOpResult) { super("Operation already accepted."); }
}

function mismatch(): never {
  throw new ConflictError("Different operation content or counter. Review the original receipt.");
}

// The existing refund column is UUID-only. Keep the queue ID verbatim in
// the operation receipt and project non-UUID legacy keys to a stable UUIDv8.
export function refundRequestKey(opId: string) {
  if (z.uuid().safeParse(opId).success) return opId;
  const hash = sha256OfJson(["ezpos/offline/return.create/v1", opId]);
  return [hash.slice(0,8), hash.slice(8,12), "8"+hash.slice(13,16),
    "a"+hash.slice(17,20), hash.slice(20,32)].join("-");
}

// Normalize the two existing browser shapes before hashing JSON. No raw
// customer, payment, credential or approval payload is copied to this table.
export function operationContent(op: OfflineOp) {
  const raw = op.payload as Record<string, unknown> | null;
  const payload = (op.type === "sale.create" && raw?.sale != null ? raw.sale : raw) as Record<string, unknown> | null;
  const dependencies: string[] = [];
  if (op.type === "sale.create" && Number.isSafeInteger(payload?.customerId)) {
    dependencies.push("customer:" + payload!.customerId);
  }
  if (op.type === "return.create" && Number.isSafeInteger(payload?.originalSaleId)) {
    dependencies.push("sale:" + payload!.originalSaleId);
  }
  if ((op.type === "drawer.close" || op.type === "drawer.movement") && typeof payload?.clientSessionId === "string") {
    dependencies.push("session:" + z.uuid().parse(payload.clientSessionId));
  }
  const fingerprint = sha256OfJson(JSON.parse(JSON.stringify({
    type: op.type, version: 1, recordedAt: op.recordedAt, payload,
  })));
  const recorded = op.recordedAt ?? (op.type === "sale.create" ? payload?.saleDate : null);
  const created = recorded == null ? null : new Date(String(recorded));
  if (created && !Number.isFinite(created.valueOf())) throw new ConflictError("Review the recorded operation time.");
  return { fingerprint, dependencies, created };
}

// Scope comes exclusively from the authenticated request and the active
// assignment. The generated sequence is local intake order, never a sync cursor.
export function operationReceipt(scope: Scope, op: OfflineOp) {
  if (env.operationReceipts === "off") return undefined;
  const { businessId, locationId, userId, terminalId } = scope;
  const store = storeIdentity();
  if (env.syncEnabled && (!store || store.businessId !== businessId || store.locationId !== locationId)) mismatch();
  const destination = store ? `shop:${store.terminalId}:${store.generation}` : "cloud";
  const { fingerprint, dependencies, created } = operationContent(op);
  async function check(conn: DbLike) {
    const { rows } = await conn.execute(sql`SELECT * FROM offline_operation_receipts
      WHERE business_id=${businessId} AND operation_id=${op.opId}`);
    const row = rows[0];
    if (!row) {
      if (env.operationReceipts === "read") throw new ConflictError("New offline operations are paused. Keep this operation queued.");
      return;
    }
    if (row.version !== 1 || row.operation_type !== op.type || row.fingerprint !== fingerprint ||
        row.location_id !== locationId || row.terminal_id !== terminalId || row.cashier_id !== userId ||
        row.destination !== destination) mismatch();
    const saved = resultSchema.safeParse(row.result);
    if (!saved.success || saved.data.opId !== op.opId ||
        (op.type === "sale.create" && (!saved.data.invoiceNumber || !saved.data.saleId))) mismatch();
    const result = saved.data as OfflineOpResult;
    if (op.type !== "sale.create" && !result.adopted) result.status = "duplicate";
    throw new AcceptedOperation(result);
  }
  return {
    lookup: () => check(db),
    async lock(tx: Tx) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"offline:"+businessId+":"+op.opId},0))`);
      await check(tx);
    },
    async commit(tx: Tx, result: OfflineOpResult) {
      if (result.status === "failed") return;
      const session = result.saleId ? sql`(SELECT shift_id FROM accepted_receipts
        WHERE business_id=${businessId} AND sale_id=${result.saleId})` : sql`${result.sessionId ?? null}::int`;
      await tx.execute(sql`INSERT INTO offline_operation_receipts
        (business_id,operation_id,operation_type,version,location_id,terminal_id,cashier_id,
         source_device,destination,register_session_id,dependencies,created_at,fingerprint,result)
        VALUES (${businessId},${op.opId},${op.type},1,${locationId},${terminalId},${userId},
          ${"terminal:"+terminalId},${destination},${session},${JSON.stringify(dependencies)}::jsonb,
          coalesce(${created?.toISOString() ?? null}::timestamptz,clock_timestamp()),
          ${fingerprint},${JSON.stringify(resultSchema.parse(result))}::jsonb)`);
    },
  };
}

export type OperationReceipt = NonNullable<ReturnType<typeof operationReceipt>>;
