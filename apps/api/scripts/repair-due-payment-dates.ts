/**
 * Preview from apps/api with
 * node --import tsx scripts/repair-due-payment-dates.ts --business-id 4 --old-timezone Asia/Dhaka
 * After review, append --apply --payment-ids 18,21 to correct only the selected rows.
 * Use the previous API process timezone. Backdated or ambiguous payments are skipped.
 */
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { db, pool } from "../src/db/schema/index.js";
import { recordAuditInTx } from "../src/services/audit.js";
import { sha256OfJson } from "../src/utils/canonicalJson.js";

const action = "sale.due_payment_timestamp_corrected";

export async function repairDuePaymentDates(businessId: number, oldTimezone: string, applyIds?: number[]) {
  const validId = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!validId(businessId) || !oldTimezone) throw Error("Provide --business-id and --old-timezone.");
  new Intl.DateTimeFormat("en", { timeZone: oldTimezone });
  if (applyIds && (!applyIds.length || !applyIds.every(validId) || new Set(applyIds).size !== applyIds.length)) {
    throw Error("Apply requires a list of unique payment IDs from the preview.");
  }
  return db.transaction(async (tx) => {
    // The old handler stored a local wall time rounded to whole seconds in
    // a UTC column. Only accept an exact match with the original HTTP audit
    // event and the original date-bearing idempotent request.
    const candidates = await tx.execute<{
      id: number; auditId: number; old: string; corrected: string; hash: string;
      saleId: number; amount: number; paymentMethod: string; reference: string | null;
      tendered: number | null; notes: string | null;
    }>(sql`
      SELECT p.id, a.id AS "auditId", p.payment_date::text AS old,
        date_trunc('second', a.created_at AT TIME ZONE 'UTC')::text AS corrected,
        p.request_hash AS hash, p.sale_id AS "saleId", p.amount::float8 AS amount,
        p.payment_method AS "paymentMethod", p.reference, p.tendered::float8 AS tendered, p.notes
      FROM sale_payments p
      JOIN businesses b ON b.id = p.business_id
      JOIN audit_log a ON a.business_id = p.business_id AND a.entity_type = 'sale_payment'
        AND a.entity_id = p.id AND a.action = 'sale.due_payment_recorded'
        AND a.event_source = 'http' AND a.request_id IS NOT NULL
      WHERE p.business_id = ${businessId} AND b.timezone = ${oldTimezone}
        AND p.request_hash IS NOT NULL AND p.idempotency_key IS NOT NULL
        AND a.metadata->>'saleId' = p.sale_id::text AND a.metadata->>'method' = p.payment_method
        AND a.metadata->'amount' = to_jsonb(p.amount)
        AND p.payment_date = date_trunc('second', a.created_at AT TIME ZONE ${oldTimezone})
        AND p.payment_date <> date_trunc('second', a.created_at AT TIME ZONE 'UTC')
        AND NOT EXISTS (SELECT 1 FROM audit_log other WHERE other.business_id = p.business_id
          AND other.entity_type = 'sale_payment' AND other.entity_id = p.id
          AND other.id <> a.id AND other.action IN ('sale.due_payment_recorded', ${action}))
      ORDER BY p.id
    `);
    const reviewed = candidates.rows.flatMap(({ id, auditId, old, corrected, hash, ...payment }) =>
      sha256OfJson({ ...payment, paymentDate: old.slice(0, 10) }) === hash
        ? [{ id, auditId, old, corrected }] : []);
    if (!applyIds) return reviewed;
    const selected = reviewed.filter((p) => applyIds.includes(p.id));
    if (selected.length !== applyIds.length) throw Error("Selection changed or ineligible. Run preview again.");
    for (const p of selected) {
      const changed = await tx.execute(sql`
        UPDATE sale_payments SET payment_date = ${p.corrected}::timestamp
        WHERE business_id = ${businessId} AND id = ${p.id} AND payment_date = ${p.old}::timestamp
      `);
      if (changed.rowCount !== 1) throw Error("Payment changed during repair.");
      await recordAuditInTx(tx, {
        businessId, actorUserId: null, action, entityType: "sale_payment", entityId: p.id,
        metadata: { oldTimezone, originalAuditId: p.auditId },
        beforeState: { paymentDate: p.old }, afterState: { paymentDate: p.corrected },
      });
    }
    return selected;
  }, { isolationLevel: "serializable", accessMode: applyIds ? "read write" : "read only" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      "business-id": { type: "string" }, "old-timezone": { type: "string" },
      apply: { type: "boolean" }, "payment-ids": { type: "string" },
    } });
    const ids = values["payment-ids"]?.split(",").map(Number);
    if (!!ids !== !!values.apply) throw Error("Use --apply and --payment-ids together.");
    const rows = await repairDuePaymentDates(Number(values["business-id"]), values["old-timezone"] ?? "", ids);
    console.info(values.apply ? "Corrected payments" : "Preview only, no changes made", rows);
  } finally {
    await pool.end();
  }
}
