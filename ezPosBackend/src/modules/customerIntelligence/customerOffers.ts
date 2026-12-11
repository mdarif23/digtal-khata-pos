import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";

type DraftOffer = { id: number; name: string; targeted: boolean; audience: number };

export async function listDraftOffers(businessId: number, locationId: number) {
  const result = await db.execute<DraftOffer>(sql`
    SELECT p.id, p.name, p.crm_audience_required AS targeted, count(a.customer_id)::int AS audience
    FROM pricing_promotions p LEFT JOIN crm_offer_audience a ON a.business_id=p.business_id AND a.promotion_id=p.id
    WHERE p.business_id=${businessId} AND p.location_id=${locationId} AND not p.is_active AND p.promo_kind='discount'
    GROUP BY p.id ORDER BY p.id DESC LIMIT 50
  `);
  return result.rows;
}

export async function assignOfferAudience(businessId: number, locationId: number, actor: number, promotionId: number, ids: number[]) {
  if (ids.length === 0) throw new BadRequestError("The selected audience has no eligible customers.");
  return db.transaction(async (tx) => {
    const promotion = await tx.execute<{ is_active: boolean; promo_kind: string }>(sql`
      SELECT is_active, promo_kind FROM pricing_promotions
      WHERE business_id=${businessId} AND location_id=${locationId} AND id=${promotionId} FOR UPDATE
    `);
    if (!promotion.rows[0]) throw new NotFoundError("Promotion draft unavailable for this location.");
    if (promotion.rows[0].is_active || promotion.rows[0].promo_kind !== "discount") {
      throw new ConflictError("Audience targeting requires an inactive discount promotion.");
    }
    await tx.execute(sql`
      UPDATE pricing_promotions SET crm_audience_required=true, updated_at=now()
      WHERE business_id=${businessId} AND id=${promotionId}
    `);
    await tx.execute(sql`DELETE FROM crm_offer_audience WHERE business_id=${businessId} AND promotion_id=${promotionId}`);
    const insert = await tx.execute(sql`
      INSERT INTO crm_offer_audience (business_id, promotion_id, customer_id)
      SELECT c.business_id, ${promotionId}, c.id FROM customers c
      WHERE c.business_id=${businessId}
        AND c.id IN (SELECT value::int FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
        AND lower(trim(c.name)) NOT IN ('walk-in', 'walk in', 'walk-in customer', 'walk in customer', 'guest', 'guest customer', 'anonymous')
    `);
    if (!insert.rowCount) throw new BadRequestError("The selected audience has no eligible customers.");
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: actor, action: "customer.offer_audience_saved",
      entityType: "pricing_promotion", entityId: promotionId, metadata: { audienceSize: insert.rowCount },
    });
    return insert.rowCount;
  });
}
