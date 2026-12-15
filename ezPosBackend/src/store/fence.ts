import { sql } from "drizzle-orm";
import { env } from "../config/env.js";
import type { Tx } from "../services/audit.js";
import { ConflictError } from "../utils/handleError.js";
import { storeIdentity, storeReady } from "./runtime.js";

export interface Writer {
  terminalId: number;
  generation?: number;
  events?: boolean;
}

// Hold a shared lock until the business effect commits. Rotation/revocation
// acquires an exclusive lock on this same row.
export async function checkWriter(tx: Tx, business: number, location: number, writer: Writer) {
  const result = await tx.execute(sql`SELECT id FROM pos_terminals WHERE id=${writer.terminalId}
    AND business_id=${business} AND location_id=${location} AND is_sync_agent AND status='active'
    AND event_protocol=${writer.events === true}
    AND server_generation IS NOT DISTINCT FROM ${writer.generation ?? null}::integer
    AND (credential_expires_at IS NULL OR credential_expires_at>clock_timestamp()) FOR SHARE`);
  if (!result.rowCount) throw new ConflictError("The store server assignment changed. Reconcile pending receipts.");
}

export async function useBudget(tx: Tx, business: number, location: number, writer: Writer | undefined,
  demand: { variantId: number; quantity: number }[]) {
  const generation = env.syncEnabled ? storeIdentity()?.generation : writer?.generation;
  if (env.syncEnabled) {
    if (!storeReady() || !generation) throw new ConflictError("This store needs online verification.");
    const lock = await tx.execute(sql`SELECT 1 FROM store_runtime WHERE singleton AND NOT recovery
      AND business_id=${business} AND location_id=${location} AND generation=${generation}
      AND valid_until>clock_timestamp() AND verified_at>clock_timestamp()-interval '24 hours' FOR SHARE`);
    if (!lock.rowCount) throw new ConflictError("Store authority expired. Keep the receipt for review.");
  }
  if (!generation) return;
  const quantities = new Map<number, number>();
  for (const item of demand) quantities.set(item.variantId, (quantities.get(item.variantId) ?? 0) + item.quantity);
  for (const [variant, raw] of [...quantities].sort(([a],[b]) => a-b)) {
    const amount = Math.round(raw * 1000) / 1000;
    if (!Number.isSafeInteger(Math.round(raw*1000)) || Math.abs(amount-raw)>1e-8 || amount <= 0) throw new ConflictError("This item requires an online stock review.");
    const used = await tx.execute(sql`UPDATE store_budget SET remaining=remaining-${amount}
      WHERE business_id=${business} AND location_id=${location} AND variant_id=${variant}
      AND generation=${generation} AND remaining>=${amount}::numeric+
        coalesce((SELECT sum(e.delta) FROM stock_effects e JOIN cash_outcomes o ON o.event_id=e.sale_uuid
          JOIN cash_delivery d ON d.origin=o.origin WHERE e.business_id=${business} AND e.location_id=${location}
            AND e.variant_id=${variant} AND o.void_sale IS NOT NULL AND d.confirmed_at IS NULL),0)`);
    if (!used.rowCount) throw new ConflictError("Insufficient assigned store stock. Contact the manager.", "STORE_BUDGET");
    if (!env.syncEnabled) {
      const released = await tx.execute(sql`UPDATE inventory_stock SET reserved_quantity=greatest(0,reserved_quantity-${amount})
        WHERE business_id=${business} AND location_id=${location} AND variant_id=${variant}
        AND reserved_quantity+1e-8>=${amount}`);
      if (!released.rowCount) throw new ConflictError("Stock reservation needs reconciliation.");
    }
  }
}
