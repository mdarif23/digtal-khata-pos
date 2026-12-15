import { sql, type SQL } from "drizzle-orm";
import { businesses } from "../../db/schema/businesses.js";

/** Date-only stock comparisons use the business calendar, including the printed day. */
export function businessExpiryDateSql(businessId: number) {
  return sql`(SELECT (statement_timestamp() AT TIME ZONE ${businesses.timezone})::date
    FROM ${businesses} WHERE ${businesses.id} = ${businessId})`;
}

type PolicyField = "require_expiry" | "min_receive_days" | "min_sale_days" | "require_exact_batch";

/** Each unset field inherits independently, from product to category to business. */
export function expiryPolicyField(businessId: number, variantId: number | SQL, field: PolicyField) {
  const column = sql.identifier(field);
  return sql`(
    SELECT COALESCE(product_policy.${column}, category_policy.${column}, business_policy.${column})
    FROM product_variants v
    JOIN products p ON p.business_id = v.business_id AND p.id = v.product_id
    LEFT JOIN inventory_expiry_policies product_policy
      ON product_policy.business_id = p.business_id AND product_policy.product_id = p.id
    LEFT JOIN inventory_expiry_policies category_policy
      ON category_policy.business_id = p.business_id AND category_policy.category_id = p.category_id
    LEFT JOIN inventory_expiry_policies business_policy
      ON business_policy.business_id = p.business_id
      AND business_policy.product_id IS NULL AND business_policy.category_id IS NULL
    WHERE v.business_id = ${businessId} AND v.id = ${variantId} AND p.tracking_type = 'batch'
  )`;
}

export function batchSaleEligible(businessId: number, variantId: number | SQL, expiryDate: SQL) {
  const minimum = sql`COALESCE(${expiryPolicyField(businessId, variantId, "min_sale_days")}, 0)`;
  const required = expiryPolicyField(businessId, variantId, "require_expiry");
  return sql`(CASE WHEN ${expiryDate} IS NULL
    THEN NOT COALESCE(${required}, false) AND ${minimum} = 0
    ELSE ${expiryDate} >= ${businessExpiryDateSql(businessId)} + ${minimum}
  END)`;
}

export function receivingExpiryRequirements(businessId: number, variantId: SQL, requiredByProduct: SQL, trackingType: SQL) {
  const minimum = expiryPolicyField(businessId, variantId, "min_receive_days");
  const required = expiryPolicyField(businessId, variantId, "require_expiry");
  // Both callers already join products. Skip three correlated policy lookups per
  // non-batch line, preserving the product default when the policy doesn't apply.
  return {
    minReceiveDays: sql<number>`CASE WHEN ${trackingType} = 'batch' THEN COALESCE(${minimum}, 0) ELSE 0 END`,
    batchExpiryDateRequired: sql<boolean>`CASE WHEN ${trackingType} = 'batch'
      THEN COALESCE(${required}, ${requiredByProduct}) OR COALESCE(${minimum}, 0) > 0
      ELSE COALESCE(${requiredByProduct}, false) END`,
    receiveDay: sql<string>`${businessExpiryDateSql(businessId)}::text`,
  };
}
