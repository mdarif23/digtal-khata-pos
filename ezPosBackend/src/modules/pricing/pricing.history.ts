import { and, eq } from "drizzle-orm";
import type { DbTransaction } from "../../config/db.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { productPriceHistory } from "../../db/schema/pricing.js";
import { recordAuditInTx } from "../../services/audit.js";

/**
 * THE transactional materialization (shared by applyRecommendedPrice-style
 * single applies, bulk, proposals and the auto-update sweep). Caller holds
 * the variant FOR UPDATE. Writes the price + history row with the given
 * source and returns the history id.
 */
export async function materializePrice(
  tx: DbTransaction,
  params: {
    businessId: number;
    actorUserId: number | null;
    variantId: number;
    oldPrice: number;
    newPrice: number;
    cost: number | null;
    ruleId: number | null;
    source: "rule_apply" | "proposal" | "auto_update" | "bulk" | "import" | "override" | "manual";
    proposalId?: number | null;
    reason?: string | null;
    auditAction: string;
    locationId?: number | null;
    writeCatalog?: boolean;
    auditMetadata?: Record<string, unknown>;
  },
): Promise<number> {
  if (params.writeCatalog !== false) await tx
    .update(productVariants)
    .set({ sellingPrice: params.newPrice })
    .where(
      and(
        eq(productVariants.id, params.variantId),
        eq(productVariants.businessId, params.businessId),
      ),
    );
  // updated_at (LAN sync watermark) is maintained by trigger.

  const [historyRow] = await tx
    .insert(productPriceHistory)
    .values({
      businessId: params.businessId,
      variantId: params.variantId,
      oldPrice: params.oldPrice,
      newPrice: params.newPrice,
      source: params.source,
      ruleId: params.ruleId ?? null,
      proposalId: params.proposalId ?? null,
      costAtChange: params.cost,
      reason: params.reason?.trim() || null,
      changedByUserId: params.actorUserId,
    })
    .returning({ id: productPriceHistory.id });
  if (!historyRow) throw new Error("Price history insert returned no row.");

  await recordAuditInTx(tx, {
    businessId: params.businessId,
    actorUserId: params.actorUserId,
    action: params.auditAction,
    entityType: "product_variant",
    entityId: params.variantId,
    locationId: params.locationId ?? null,
    beforeState: { sellingPrice: params.oldPrice },
    afterState: { sellingPrice: params.newPrice },
    metadata: {
      oldPrice: params.oldPrice,
      newPrice: params.newPrice,
      historyId: historyRow.id,
      source: params.source,
      reason: params.reason ?? null,
      ...(params.ruleId != null ? { ruleId: params.ruleId } : {}),
      ...(params.proposalId != null ? { proposalId: params.proposalId } : {}),
      ...(params.auditMetadata ?? {}),
    },
  });
  return historyRow.id;
}

