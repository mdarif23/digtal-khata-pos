import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import type { DbLike } from "../../services/audit.js";
import { adjustmentSchema } from "./forecastPlanning.schema.js";

export const saveAction = "inventory.forecast.adjustment.save";
export const removeAction = "inventory.forecast.adjustment.remove";
export const entityType = "inventory_forecast_adjustment";

export async function readAdjustmentScope(client: Pick<DbLike, "execute">, businessId: number, variantId: number) {
  const result = await client.execute<{ categoryId: number | null; trackingType: string | null }>(sql`
    SELECT p.category_id AS "categoryId", p.tracking_type AS "trackingType"
    FROM product_variants v JOIN products p ON p.id = v.product_id AND p.business_id = v.business_id
    WHERE v.business_id = ${businessId} AND v.id = ${variantId}
      AND v.status IS DISTINCT FROM 'deleted' AND p.status IS DISTINCT FROM 'deleted'
  `);
  if (!result.rows[0]) throw new NotFoundError("Variant not found.");
  return result.rows[0];
}

export async function readForecastAdjustments(
  businessId: number, locationId: number, variantId: number, today: string, horizonEnd: string,
  client: Pick<DbLike, "execute"> = db, includeHistory = false,
) {
  const rules = await readForecastAdjustmentsByVariant(businessId, locationId, [variantId], today, horizonEnd, client, includeHistory);
  return rules.get(variantId) ?? [];
}

export async function readForecastAdjustmentsByVariant(
  businessId: number, locationId: number, variantIds: number[], today: string, horizonEnd: string,
  client: Pick<DbLike, "execute">, includeHistory = false,
) {
  const result = await client.execute<{
    id: number; targetId: number; variantId: number | null; categoryId: number | null; metadata: unknown; createdAt: string; createdBy: number | null;
  }>(sql`
    SELECT a.id, v.id AS "targetId", a.entity_id AS "variantId", p.category_id AS "categoryId", a.metadata,
      a.created_at::text AS "createdAt", a.actor_user_id AS "createdBy"
    FROM product_variants v JOIN products p ON p.id = v.product_id AND p.business_id = v.business_id
    JOIN audit_log a ON a.business_id = v.business_id AND a.location_id = ${locationId}
      AND a.action = ${saveAction} AND a.entity_type = ${entityType}
      AND (a.entity_id = v.id OR a.entity_id IS NULL AND
        (a.metadata->>'scope' = 'location' OR a.metadata->>'scope' = 'category' AND a.metadata->>'categoryId' = p.category_id::text))
    WHERE v.business_id = ${businessId} AND v.id = ANY(${sql.param(variantIds)}::int[])
      AND (${includeHistory} OR (a.metadata->>'start' <= ${horizonEnd} AND
        (a.metadata->>'end' >= ${today} OR a.metadata->>'annual' = 'true')))
      AND NOT EXISTS (SELECT 1 FROM audit_log gone
        WHERE gone.business_id = a.business_id AND gone.location_id = a.location_id AND gone.action = ${removeAction}
          AND gone.entity_type = ${entityType} AND gone.entity_id = a.id)
    ORDER BY a.id DESC
  `);
  const parsedRows = result.rows.flatMap(({ metadata, ...row }) => {
    const parsed = adjustmentSchema.safeParse(metadata);
    if (!parsed.success) return [];
    const categoryId = parsed.data.kind === "event" && parsed.data.scope === "category" ? row.categoryId : null;
    return [{ ...row, ...parsed.data, categoryId }];
  });
  return new Map(Object.entries(Object.groupBy(parsedRows, (row) => row.targetId))
    .map(([targetId, rules]) => [Number(targetId), rules!.map(({ targetId: _targetId, ...rule }) => rule)]));
}

export function requireForecastAdjustment(
  rules: Awaited<ReturnType<typeof readForecastAdjustments>>, adjustmentId: number,
) {
  const rule = rules.find(({ id }) => id === adjustmentId);
  if (!rule) throw new BadRequestError("The forecast adjustment is no longer available.");
  return rule;
}
