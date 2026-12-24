import { sql } from "drizzle-orm";
import type { Tx } from "../../services/audit.js";
import { getEntitlements, planHasFeature } from "../../services/entitlements.js";
import { computeSubscriptionState } from "../../utils/subscription.js";
import { ConflictError } from "../../utils/handleError.js";

// SHARE permits concurrent checkouts but conflicts with a mode review's
// FOR UPDATE. A request accepted by earlier middleware can still lose the race.
export async function lockCounterMode(tx: Tx, businessId: number) {
  const result = await tx.execute(sql`SELECT id FROM businesses WHERE id=${businessId}
    AND status='active' AND mode<>'online_only' FOR SHARE`);
  if (!result.rowCount)
    throw new ConflictError("Counter sales are no longer active. Refresh business operations.");
}

export type OnlineAccess =
  | { kind: "storefrontApi"; keyId: number; scope?: "orders:manage" | "payments:write" }
  | { kind: "woocommerceIntegration" }
  | { kind: "hostedStorefront" };

export async function lockOnlineCheckout(
  tx: Tx,
  businessId: number,
  source: OnlineAccess,
  integrationId: number | null,
) {
  const result = await tx.execute(sql`SELECT id FROM businesses WHERE id=${businessId}
    AND status='active' AND mode<>'physical_only' FOR SHARE`);
  if (!result.rowCount) throw new ConflictError("Online checkout is no longer active.");
  const ent = await getEntitlements(businessId, tx);
  if (
    !planHasFeature(ent, source.kind) ||
    computeSubscriptionState(ent.subscription).accessMode !== "full"
  )
    throw new ConflictError("Online checkout is unavailable on this subscription.");
  // Disconnect locks the store before suspending its keys. Match that order here.
  if (integrationId !== null) {
    const store = await tx.execute(sql`SELECT id FROM integrations WHERE business_id=${businessId}
      AND id=${integrationId} AND status='connected' FOR SHARE`);
    if (!store.rowCount) throw new ConflictError("This store is no longer connected.");
  }
  if (source.kind === "storefrontApi") {
    const key = await tx.execute(sql`SELECT id FROM storefront_api_keys WHERE business_id=${businessId}
      AND id=${source.keyId} AND revoked_at IS NULL AND suspended_at IS NULL AND NOT sandbox_only
      AND integration_id IS NOT DISTINCT FROM ${integrationId}::int
      AND ${source.scope ?? "orders:write"}=ANY(scopes)
      AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE`);
    if (!key.rowCount)
      throw new ConflictError("Website credentials changed. Verify the site before continuing.");
  }
}
