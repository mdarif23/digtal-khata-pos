import { createHmac } from "node:crypto";
import type { Request, Response } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/schema/index.js";
import { env } from "../config/env.js";
import { getBusinessId } from "../middleware/business.js";
import { getLocationId } from "../middleware/location.js";
import { recordAuditInTx } from "../services/audit.js";
import { sendSafeError } from "../utils/safeError.js";

// Cloud can only report the current generation's last sample. No sample is
// different from an empty store queue.
export async function recoveryHealth(req: Request, res: Response) {
  try {
    const b = getBusinessId(req),
      l = getLocationId(req);
    const source = env.syncEnabled
      ? sql`
 SELECT now() AS sampled, count(*)::int+
 (SELECT count(*)::int FROM store_delivery d JOIN store_work w USING(id) WHERE w.business_id=${b} AND w.location_id=${l} AND d.confirmed_at IS NULL)+
 (SELECT count(*)::int FROM cash_delivery d JOIN cash_holds h USING(origin) WHERE h.business_id=${b} AND h.location_id=${l} AND d.confirmed_at IS NULL) AS pending,
 least(min((document->>'recordedAt')::timestamptz),
      (SELECT min(s.recorded_at) FROM store_delivery d JOIN store_work w USING(id) JOIN store_decisions s USING(id)
       WHERE w.business_id=${b} AND w.location_id=${l} AND d.confirmed_at IS NULL),
      (SELECT min(c.recorded_at) FROM cash_delivery d JOIN cash_holds h USING(origin) JOIN cash_outcomes c USING(origin)
       WHERE h.business_id=${b} AND h.location_id=${l} AND d.confirmed_at IS NULL)) AS oldest,
 (SELECT last_push_at FROM sync_state WHERE stream='push') AS push,
 (SELECT last_pull_at FROM sync_state WHERE stream='stock') AS pull,
 count(*) FILTER (WHERE last_error IS NOT NULL OR state='needs_review')::int+
 (SELECT count(*)::int FROM store_delivery d JOIN store_work w USING(id) WHERE w.business_id=${b} AND w.location_id=${l} AND d.needs_review AND d.confirmed_at IS NULL)+
 (SELECT count(*)::int FROM cash_delivery d JOIN cash_holds h USING(origin) WHERE h.business_id=${b} AND h.location_id=${l} AND d.needs_review AND d.confirmed_at IS NULL) AS failures
 FROM sync_outbox WHERE business_id=${b} AND location_id=${l} AND state<>'acknowledged'`
      : sql`SELECT sampled_at AS sampled,(summary->>'pending')::int AS pending, (summary->>'oldest')::timestamptz AS oldest,
 (summary->>'push')::timestamptz AS push,(summary->>'pull')::timestamptz AS pull,(summary->>'disputed')::int AS failures
 FROM store_health WHERE business_id=${b} AND location_id=${l} AND generation=agent.server_generation`;
    const [data] = (
      await db.execute(sql`
 WITH branch AS (SELECT id,idempotency_key,sync_uuid FROM sales WHERE business_id=${b} AND location_id=${l}),
 intents AS (SELECT i.status,i.captured_sale_payment_id FROM sale_payment_intents i JOIN branch s ON s.id=i.sale_id WHERE i.business_id=${b}),
 duplicates AS (
 SELECT 1 FROM branch WHERE idempotency_key IS NOT NULL GROUP BY idempotency_key HAVING count(*)>1
 UNION ALL SELECT 1 FROM branch WHERE sync_uuid IS NOT NULL GROUP BY sync_uuid HAVING count(*)>1
 UNION ALL SELECT 1 FROM intents WHERE captured_sale_payment_id IS NOT NULL GROUP BY captured_sale_payment_id HAVING count(*)>1
 UNION ALL SELECT 1 FROM sale_payments p JOIN branch s ON s.id=p.sale_id WHERE p.business_id=${b} AND p.idempotency_key IS NOT NULL GROUP BY p.idempotency_key HAVING count(*)>1)
 SELECT ${l}::int AS location, agent.id AS agent, health.*,
 (SELECT count(*)::int FROM duplicates) AS duplicates,
 (SELECT count(*)::int FROM intents WHERE status='pending')+
 (SELECT count(*)::int FROM pos_card_checkouts WHERE business_id=${b} AND location_id=${l} AND status IN ('pending','review')) AS payments,
 (SELECT count(*)::int FROM sync_conflicts c JOIN pos_terminals t ON t.id=c.terminal_id AND t.business_id=c.business_id
 WHERE c.business_id=${b} AND t.location_id=${l} AND c.status='open') AS conflicts,
 (SELECT count(*)::int FROM register_sessions s JOIN registers r ON r.id=s.register_id AND s.business_id=r.business_id
 WHERE s.business_id=${b} AND r.location_id=${l} AND s.closed_at>now()-interval '24 hours' AND s.difference<>0) AS variances,
 (SELECT count(*)::int FROM (SELECT DISTINCT ON (entity_id) action FROM audit_log WHERE business_id=${b} AND location_id=${l}
 AND entity_type='terminal' AND action IN ('recovery.update_failed','recovery.update_restored') ORDER BY entity_id,id DESC) flags WHERE action='recovery.update_failed') AS updates
 FROM (SELECT 1) seed LEFT JOIN LATERAL (SELECT id,server_generation FROM pos_terminals
 WHERE business_id=${b} AND location_id=${l} AND is_sync_agent AND status='active' AND server_generation IS NOT NULL ORDER BY server_generation DESC LIMIT 1) agent ON true
 LEFT JOIN LATERAL (${source}) health ON true`)
    ).rows;
    return res.set("Cache-Control", "no-store").json({ data });
  } catch (error) {
    return sendSafeError(res, error, "Cannot check recovery status.");
  }
}

const input = z.union([
  z.strictObject({
    decision: z.enum(["update_failed", "update_restored"]),
    terminal: z.number().int().positive(),
    request: z.string().uuid(),
  }),
  z.strictObject({
    decision: z.enum(["inspect", "verify", "escalate"]),
    reference: z.string().trim().min(1).max(160),
    request: z.string().uuid(),
    revision: z.string().length(64).optional(),
  }),
]);
function sign(value: unknown) {
  return createHmac("sha256", env.jwtSecret)
    .update(JSON.stringify(["recovery", value]))
    .digest("hex");
}

// Link different printed references back to the same sale. A failed offline
// operation alone is never proof of a sale. Ignore raw payloads and errors.
function evidence(b: number, l: number, ref: string, withAllowances: boolean) {
  // A reservation can outlive a lost phone. It says nothing about whether
  // money changed hands. Never turn an outstanding grant into a rejection.
  const grants = withAllowances
    ? sql`SELECT state,terminal_id,sale_id FROM android_offline_grants
 WHERE business_id=${b} AND location_id=${l} AND op::text=${ref} AND state IN ('ready','posted','confirmed')`
    : sql`SELECT NULL::text AS state, NULL::int AS terminal_id, NULL::int AS sale_id WHERE false`;
  const accepted =
    env.operationReceipts === "off"
      ? sql`SELECT NULL::text AS sale WHERE false`
      : sql`
 SELECT o.terminal_id, o.result->>'saleId' AS sale FROM offline_operation_receipts o
 WHERE o.business_id=${b} AND o.location_id=${l} AND o.operation_id=${ref}
 AND o.operation_type='sale.create' AND o.result->>'status' IN ('applied','duplicate')`;
  return sql`WITH ops AS (${accepted}), grants AS (${grants}),
 payments AS (
 SELECT 'card' AS kind,checkout_id::text AS key,terminal_id,sale_id,status FROM pos_card_checkouts
 WHERE business_id=${b} AND location_id=${l} AND (checkout_id::text=${ref} OR transaction_id=${ref})
 UNION ALL SELECT 'intent',i.id::text,s.terminal_id,s.id,i.status FROM sale_payment_intents i
 JOIN sales s ON i.business_id=s.business_id AND i.sale_id=s.id
 WHERE s.business_id=${b} AND s.location_id=${l} AND i.idempotency_key=${ref}),
 matches AS (
 SELECT s.id,s.status,coalesce(r.counter_id,s.terminal_id) AS terminal_id,s.invoice_number,r.delivery_state,r.confirmed_invoice,r.digest,s.idempotency_key
 FROM sales s LEFT JOIN receipt_status r ON r.business_id=s.business_id AND r.location_id=s.location_id AND r.sale_id=s.id
 WHERE s.business_id=${b} AND s.location_id=${l} AND (
 s.invoice_number=${ref} OR s.idempotency_key=${ref} OR s.sync_uuid::text=${ref}
 OR r.browser_key=${ref} OR r.store_invoice=${ref} OR r.provisional=${ref} OR r.confirmed_invoice=${ref} OR r.origin_uuid::text=${ref}
 OR s.id IN (SELECT sale_id FROM grants) OR s.id IN (SELECT sale_id FROM payments) OR s.id::text IN (SELECT sale FROM ops)
 OR s.sync_uuid IN (SELECT entity_id FROM sync_outbox WHERE business_id=${b} AND location_id=${l} AND kind='sale' AND event_id::text=${ref})
 OR s.sync_uuid IN (SELECT entity_id FROM sync_inbox WHERE business_id=${b} AND location_id=${l} AND kind='sale' AND event_id::text=${ref}))
 LIMIT 2),
 conflicts AS (
 SELECT c.id,c.terminal_id,c.status,c.reason FROM sync_conflicts c JOIN pos_terminals t ON c.business_id=t.business_id AND c.terminal_id=t.id
 WHERE c.business_id=${b} AND t.location_id=${l} AND c.op_type='sale.create' AND
 (c.op_id=${ref} OR c.op_id IN (SELECT idempotency_key FROM matches))
 ORDER BY (c.status='open') DESC,c.id DESC LIMIT 1)
 SELECT m.id AS sale, m.status, m.delivery_state AS delivery, m.digest,
 CASE WHEN m.delivery_state='confirmed' THEN m.confirmed_invoice WHEN m.delivery_state IS NULL THEN m.invoice_number END AS invoice,
 g.state AS allowance, coalesce(m.terminal_id,c.terminal_id,p.terminal_id,g.terminal_id) AS terminal,c.id AS conflict,c.status AS review,
 CASE WHEN c.reason IN ('negative_stock_open_mode','batch_shortfall','allocation_exceeded','delivery_fee_mismatch','stock') THEN c.reason
 WHEN c.id IS NOT NULL THEN 'review' END AS reason,
 p.key,p.kind,p.status AS payment,p.sale_id AS linked,
 EXISTS(SELECT FROM sale_payment_intents i WHERE i.business_id=${b} AND i.sale_id=m.id AND i.status='pending') OR
 EXISTS(SELECT FROM pos_card_checkouts x WHERE x.business_id=${b} AND x.location_id=${l} AND x.sale_id=m.id AND x.status IN ('pending','review')) AS uncertain
 FROM (SELECT 1) seed LEFT JOIN grants g ON true LEFT JOIN matches m ON true LEFT JOIN payments p ON true LEFT JOIN conflicts c ON true
 WHERE g.state IS NOT NULL OR m.id IS NOT NULL OR p.key IS NOT NULL OR c.id IS NOT NULL LIMIT 2`;
}
type Evidence = {
  allowance: string | null;
  sale: number | null;
  status: string | null;
  delivery: string | null;
  invoice: string | null;
  terminal: number | null;
  review: string | null;
  reason: string | null;
  payment: string | null;
  linked: number | null;
  uncertain: boolean;
};
function classify(row: Evidence) {
  if (row.uncertain || row.payment === "pending" || row.payment === "review")
    return "payment_uncertain";
  if (row.payment === "failed" || row.payment === "cancelled")
    return "payment_rejected";
  if (row.payment === "refunded") return "refunded";
  if (
    row.payment &&
    (!row.sale ||
      row.sale !== row.linked ||
      !["completed", "captured"].includes(row.payment))
  )
    return "payment_uncertain";
  if (row.allowance === "ready" || (!row.sale && row.allowance))
    return "device_pending";
  if (!row.sale) return "unapplied";
  if (row.status === "cancelled" || row.status === "refunded")
    return row.status;
  if (row.status !== "completed") return "sale_pending";
  if (row.review === "open" || row.delivery === "disputed")
    return "applied_review";
  if (row.allowance === "posted") return "device_ack";
  if (row.delivery === "pending" || (!row.delivery && env.syncEnabled))
    return "awaiting_ack";
  return row.invoice ? "confirmed" : "sale_pending";
}

export async function recoveryLookup(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const parsed = input.safeParse(req.body);
  if (!parsed.success)
    return res.status(400).json({ message: "Invalid recovery request." });
  const cmd = parsed.data;
  try {
    const b = getBusinessId(req),
      l = getLocationId(req),
      actor = req.user!.id;
    const result = await db.transaction(async (tx) => {
      const fingerprint = sign([b, l, actor, cmd]);
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${cmd.request},12))`,
      );
      const prior = (
        await tx.execute(sql`SELECT metadata FROM audit_log WHERE business_id=${b} AND location_id=${l}
 AND actor_user_id=${actor} AND request_id=${cmd.request} AND action LIKE 'recovery.%' LIMIT 1`)
      ).rows[0];
      if (
        prior &&
        (prior.metadata as { fingerprint: string }).fingerprint !== fingerprint
      )
        return { error: 409 };
      const audit = async (
        type: string,
        id: number,
        metadata: Record<string, unknown>,
      ) => {
        if (!prior)
          await recordAuditInTx(tx, {
            businessId: b,
            locationId: l,
            actorUserId: actor,
            requestId: cmd.request,
            action: "recovery." + cmd.decision,
            entityType: type,
            entityId: id,
            metadata: { fingerprint, ...metadata },
          });
      };
      if ("terminal" in cmd) {
        const terminal = (
          await tx.execute(
            sql`SELECT id FROM pos_terminals WHERE business_id=${b} AND location_id=${l} AND id=${cmd.terminal} AND NOT is_sync_agent`,
          )
        ).rows[0];
        if (!terminal) return { error: 404 };
        await audit("terminal", cmd.terminal, {});
        return { saved: true };
      }
      const optional = (
        await tx.execute(
          sql`SELECT to_regclass('android_offline_grants') IS NOT NULL AS installed`,
        )
      ).rows[0];
      const rows = (
        await tx.execute(
          evidence(b, l, cmd.reference, optional?.installed === true),
        )
      ).rows;
      if (!rows.length) return { error: 404 };
      if (rows.length > 1) return { error: 409 };
      const row = rows[0] as unknown as Evidence;
      const state = classify(row),
        revision = sign([b, l, actor, cmd.reference, row, state]);
      const verifiable = [
        "confirmed",
        "payment_rejected",
        "cancelled",
        "refunded",
      ].includes(state);
      if (
        cmd.decision !== "inspect" &&
        (cmd.revision !== revision ||
          (cmd.decision === "verify" && !verifiable))
      )
        return { error: 409 };
      const lookup = sign([b, l, cmd.reference]);
      await audit("location", l, {
        lookup,
        revision,
        state,
        terminal: row.terminal,
        operation: z.string().uuid().safeParse(cmd.reference).data,
      });
      const last = (
        await tx.execute(sql`SELECT action,created_at FROM audit_log WHERE business_id=${b} AND location_id=${l} AND metadata->>'lookup'=${lookup}
 AND action IN ('recovery.verify','recovery.escalate') ORDER BY id DESC LIMIT 1`)
      ).rows[0];
      return {
        state,
        revision,
        terminal: row.terminal,
        reason: row.reason,
        delivery: row.delivery,
        invoice: row.invoice,
        verifiable,
        last: last ?? null,
      };
    });
    if ("error" in result)
      return res.status(result.error!).json({
        message:
          result.error === 404
            ? "No matching record here."
            : "Check the current receipt and reference again.",
      });
    return res.json({ data: result });
  } catch (error) {
    return sendSafeError(res, error, "Cannot check this reference.");
  }
}
