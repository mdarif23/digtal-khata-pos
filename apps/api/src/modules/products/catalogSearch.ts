import { sql } from "drizzle-orm";

// A typed SKU or barcode can contain LIKE metacharacters. Treat them literally.
export function containsText(value: string) {
  return "%" + value.replace(/[!%_]/g, char => "!" + char) + "%";
}

// Match each indexed catalog field before joining to document lines. IN
// discards duplicate hits (a product and its SKU may both match).
export function matchingVariants(businessId: number, term: string, options: { barcode: boolean; option: boolean }) {
  return sql`
    SELECT v.id FROM product_variants v
    WHERE v.business_id = ${businessId}
      AND (lower(v.sku) LIKE lower(${term}) ESCAPE '!'
        ${options.barcode ? sql`OR lower(v.barcode) LIKE lower(${term}) ESCAPE '!'` : sql``})
    UNION ALL
    SELECT v.id FROM products p
    JOIN product_variants v ON v.product_id = p.id AND v.business_id = p.business_id
    WHERE p.business_id = ${businessId} AND lower(p.name) LIKE lower(${term}) ESCAPE '!'
    ${options.option ? sql`
      UNION ALL
      SELECT vv.variant_id FROM variant_values vv
      JOIN variant_options vo ON vo.id = vv.option_id AND vo.business_id = vv.business_id
      WHERE vv.business_id = ${businessId} AND lower(vo.value) LIKE lower(${term}) ESCAPE '!'
    ` : sql``}
  `;
}
