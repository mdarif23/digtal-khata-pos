import { sql } from "drizzle-orm";
import type { Tx } from "../../services/audit.js";
import { ConflictError } from "../../utils/handleError.js";

export interface ReviewedPack {
  variantId: number;
  uomConversionId?: number | undefined;
  conversionFactor?: number | undefined;
}

// Check the reviewed conversion under the caller's transaction. A variant's
// own active pack takes precedence over a product-wide conversion.
export async function resolvePack(
  tx: Tx,
  businessId: number,
  line: ReviewedPack,
): Promise<string | undefined> {
  if(!line.uomConversionId) return;
  const [pack]=(await tx.execute(sql`
    SELECT u.abbreviation FROM product_unit_conversions c
      JOIN product_variants v ON v.business_id=c.business_id AND v.product_id=c.product_id
      JOIN units u ON u.business_id=c.business_id AND u.id=c.unit_id
    WHERE c.business_id=${businessId} AND c.id=${line.uomConversionId} AND v.id=${line.variantId}
      AND (c.variant_id IS NULL OR c.variant_id=v.id)
      AND c.status='active' AND c.is_sale_enabled AND c.conversion_factor=${line.conversionFactor}
      AND NOT EXISTS (SELECT 1 FROM product_unit_conversions other WHERE other.business_id=c.business_id
        AND other.product_id=c.product_id AND other.unit_id=c.unit_id AND other.variant_id=v.id
        AND other.status='active' AND other.is_sale_enabled AND c.variant_id IS NULL)
    FOR SHARE OF c,u`)).rows;
  if(!pack) throw new ConflictError("Package or size changed. Check the selling unit before resuming.");
  return String(pack.abbreviation);
}
