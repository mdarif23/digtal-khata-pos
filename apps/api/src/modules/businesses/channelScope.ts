import { sql, type SQL } from "drizzle-orm";

// A website key can see every child invoice, including orders from branches
// that were later removed from its routing policy. Check the entire boundary.
export function assignedSites(businessId: number, userId: number): SQL {
  return sql`SELECT site.id FROM integrations site
    JOIN user_location_assignments primary_access ON primary_access.business_id=site.business_id
       AND primary_access.location_id=site.location_id AND primary_access.user_id=${userId}
    LEFT JOIN channel_policies policy ON policy.integration_id=site.id AND policy.business_id=site.business_id
    WHERE site.business_id=${businessId}
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(policy.checkout->'branches') branch(id)
        WHERE NOT EXISTS (SELECT 1 FROM user_location_assignments a
          WHERE a.user_id=${userId} AND a.business_id=site.business_id AND a.location_id=branch.id::int))
      AND (site.platform<>'custom_storefront' OR NOT EXISTS (
        SELECT 1 FROM sales s WHERE s.integration_id=site.id AND s.business_id=site.business_id
         AND NOT EXISTS (SELECT 1 FROM user_location_assignments a
          WHERE a.user_id=${userId} AND a.business_id=site.business_id AND a.location_id=s.location_id)))`;
}

export function manageableKeys(businessId: number, userId: number, owner: boolean) {
  if (owner) return sql`true`;
  // Shared live keys span the entire business. Sample keys have no live data.
  return sql`(storefront_api_keys.sandbox_only OR storefront_api_keys.integration_id IN (${assignedSites(businessId, userId)}))`;
}
