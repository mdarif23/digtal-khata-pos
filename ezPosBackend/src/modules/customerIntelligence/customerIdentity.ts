import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { customers } from "../../db/schema/customers.js";
import { shoppers } from "../../db/schema/shoppers.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";

export function normalizePhone(value: string | null | undefined, country?: string | null) {
  const phone = value?.trim().replace(/[\s().-]/g, "").replace(/^00/, "+");
  if (!phone) return null;
  if (/^(BD|Bangladesh)$/i.test(country ?? "") && /^01[3-9]\d{8}$/.test(phone)) {
    return "+880" + phone.slice(1);
  }
  if (/^8801[3-9]\d{8}$/.test(phone)) return "+" + phone;
  return /^\+[1-9]\d{6,14}$/.test(phone) ? phone : null;
}

export function normalizedPhoneSql(phone: SQL, country: SQL) {
  const compact = sql`regexp_replace(regexp_replace(trim(${phone}), '[[:space:]().-]', '', 'g'), '^00', '+')`;
  return sql`CASE
    WHEN ${compact} ~ '^[+][1-9][0-9]{6,14}$' THEN ${compact}
    WHEN ${compact} ~ '^8801[3-9][0-9]{8}$' THEN '+' || ${compact}
    WHEN lower(${country}) IN ('bd','bangladesh') AND ${compact} ~ '^01[3-9][0-9]{8}$'
      THEN '+880' || substring(${compact} from 2)
    ELSE NULL END`;
}

export function normalizeEmail(value?: string | null) {
  const email = value?.trim().toLowerCase();
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** Only a storefront-authenticated shopper can create an automatic link. */
export async function customerForShopper(tx: Tx, businessId: number, shopperId?: number | null) {
  if (!shopperId) return null;
  const [shopper] = await tx.select({
    id: shoppers.id,
    fullName: shoppers.fullName,
    phone: shoppers.phone,
    email: shoppers.email,
  }).from(shoppers).where(and(
    eq(shoppers.id, shopperId), eq(shoppers.businessId, businessId), eq(shoppers.status, "active"),
  )).for("update");
  if (!shopper) throw new BadRequestError("Shopper account is unavailable.");
  const link = await tx.execute<{ customer_id: number }>(sql`
    SELECT customer_id FROM crm_shopper_links WHERE business_id = ${businessId} AND shopper_id = ${shopperId}
  `);
  if (link.rows[0]) return link.rows[0].customer_id;
  const [customer] = await tx.insert(customers).values({
    businessId,
    name: shopper.fullName?.trim() || "Online customer",
    email: normalizeEmail(shopper.email),
    phone: shopper.phone,
  }).returning({ id: customers.id });
  if (!customer) throw new Error("Unable to create shopper customer.");
  await tx.execute(sql`
    INSERT INTO crm_shopper_links (business_id, shopper_id, customer_id)
    VALUES (${businessId}, ${shopperId}, ${customer.id})
  `);
  return customer.id;
}

export async function reviewIdentity(businessId: number, sourceId: number, targetId: number) {
  if (sourceId === targetId) throw new BadRequestError("Select two different customer records.");
  const result = await db.execute(sql`
    SELECT c.id, c.name, c.email, c.phone, c.marketing_opt_in AS "marketingOptIn",
      c.transactional_opt_out AS "transactionalOptOut", c.credit_limit AS "creditLimit",
      (SELECT count(*)::int FROM sales s WHERE s.business_id=c.business_id AND s.customer_id=c.id) AS sales,
      (SELECT count(*)::int FROM customer_credits x WHERE x.business_id=c.business_id AND x.customer_id=c.id) AS "creditEntries",
      (SELECT count(*)::int FROM customer_warranties x WHERE x.business_id=c.business_id AND x.customer_id=c.id) AS warranties,
      (SELECT count(*)::int FROM loyalty_ledger x WHERE x.business_id=c.business_id AND x.customer_id=c.id) AS "loyaltyEntries",
      (SELECT count(*)::int FROM crm_shopper_links x WHERE x.business_id=c.business_id AND x.customer_id=c.id) AS "shopperAccounts"
    FROM customers c WHERE c.business_id=${businessId} AND c.id IN (${sourceId}, ${targetId}) ORDER BY c.id
  `);
  if (result.rows.length !== 2) throw new NotFoundError("Customer record unavailable.");
  return result.rows;
}

export async function changeIdentityLink(
  businessId: number, actorUserId: number, sourceId: number, targetId: number, undo: boolean,
) {
  if (sourceId === targetId) throw new BadRequestError("Select two different customer records.");
  await db.transaction(async (tx) => {
    // Serialize the business's link graph so concurrent operations cannot create chains or cycles.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(16001, ${businessId})`);
    const records = await tx.execute(sql`
      SELECT id FROM customers WHERE business_id=${businessId} AND id IN (${sourceId}, ${targetId}) FOR UPDATE
    `);
    if (records.rows.length !== 2) throw new NotFoundError("Customer record unavailable.");
    if (undo) {
      const removed = await tx.execute(sql`
        DELETE FROM crm_customer_links
        WHERE business_id=${businessId} AND source_id=${sourceId} AND target_id=${targetId} RETURNING source_id
      `);
      if (!removed.rows.length) throw new NotFoundError("Identity link unavailable.");
    } else {
      const conflict = await tx.execute<{ source_id: number; target_id: number }>(sql`
        SELECT source_id, target_id FROM crm_customer_links WHERE business_id=${businessId}
          AND (source_id IN (${sourceId}, ${targetId}) OR target_id=${sourceId})
      `);
      if (conflict.rows.some((link) => link.source_id === sourceId && link.target_id === targetId)) return;
      if (conflict.rows.length) throw new ConflictError("Resolve the customer's existing identity link first.");
      await tx.execute(sql`
        INSERT INTO crm_customer_links (business_id, source_id, target_id) VALUES (${businessId}, ${sourceId}, ${targetId})
      `);
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, entityType: "customer", entityId: sourceId,
      action: undo ? "customer.identity_unlinked" : "customer.identity_linked", metadata: { targetId },
    });
  });
}

export async function listWooIdentityLinks(businessId: number, customerId: number) {
  const { rows } = await db.execute(sql`
    SELECT a.integration_id AS "integrationId", i.name,a.external_customer_id AS "externalId"
    FROM crm_external_customer_links a JOIN integrations i ON i.business_id=a.business_id AND i.id=a.integration_id
    WHERE a.business_id=${businessId} AND a.customer_id=${customerId} ORDER BY i.name,a.external_customer_id
  `);
  return rows;
}

export async function changeWooIdentityLink(businessId: number, actor: number, customerId: number,
  integrationId: number, externalId: string, evidence: string | null) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(16001,${businessId})`);
    const result = evidence === null ? await tx.execute(sql`
      DELETE FROM crm_external_customer_links
      WHERE business_id=${businessId} AND integration_id=${integrationId} AND external_customer_id=${externalId} AND customer_id=${customerId}
      RETURNING customer_id
    `) : await tx.execute(sql`
      INSERT INTO crm_external_customer_links (business_id,integration_id,external_customer_id,customer_id,evidence)
      SELECT i.business_id,i.id,${externalId},c.id,${evidence} FROM integrations i
      JOIN customers c ON c.business_id=i.business_id AND c.id=${customerId}
      WHERE i.business_id=${businessId} AND i.id=${integrationId} AND i.platform='woocommerce'
        AND NOT EXISTS (SELECT 1 FROM crm_customer_links l WHERE l.business_id=c.business_id AND l.source_id=c.id)
        AND EXISTS (SELECT 1 FROM sales s WHERE s.business_id=i.business_id AND s.integration_id=i.id
          AND s.channel='woocommerce' AND s.external_customer_id=${externalId})
      ON CONFLICT (business_id,integration_id,external_customer_id) DO NOTHING RETURNING customer_id
    `);
    if (!result.rows.length) throw new ConflictError("The WooCommerce identity is unavailable or already linked.");
    await recordAuditInTx(tx, { businessId, actorUserId: actor, action: evidence === null ? "customer.woo_identity_unlinked" : "customer.woo_identity_linked",
      entityType: "customer", entityId: customerId, metadata: { integrationId } });
  });
}

export async function getDirectoryQuality(businessId: number) {
  const result = await db.execute<{
    total: number; noContact: number; malformedEmail: number; sharedEmailGroups: number; linkedProfiles: number;
  }>(sql`
    WITH directory AS MATERIALIZED (
      SELECT nullif(trim(phone), '') AS phone, nullif(lower(trim(email)), '') AS email
      FROM customers WHERE business_id=${businessId}
    )
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE phone IS NULL AND email IS NULL)::int AS "noContact",
      count(*) FILTER (WHERE email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$')::int AS "malformedEmail",
      (SELECT count(*)::int FROM (SELECT email FROM directory WHERE email IS NOT NULL GROUP BY email HAVING count(*)>1) shared) AS "sharedEmailGroups",
      (SELECT count(*)::int FROM crm_customer_links WHERE business_id=${businessId}) AS "linkedProfiles"
    FROM directory
  `);
  return result.rows[0]!;
}

export async function findContactMatches(businessId: number, customerId: number, country: string | null) {
  const [customer] = await db.select({ phone: customers.phone, email: customers.email }).from(customers)
    .where(and(eq(customers.id, customerId), eq(customers.businessId, businessId)));
  if (!customer) throw new NotFoundError("Customer record unavailable.");
  const phone = normalizePhone(customer.phone, country);
  const email = normalizeEmail(customer.email);
  if (!phone && !email) return [];
  const matches = await db.execute<{ id: number; name: string; phoneMatch: boolean; emailMatch: boolean }>(sql`
    WITH contacts AS (
      SELECT id, name, COALESCE(lower(trim(email)) = ${email}, false) AS "emailMatch",
        COALESCE(${normalizedPhoneSql(sql`phone`, sql`${country}::text`)} = ${phone}, false) AS "phoneMatch"
      FROM customers WHERE business_id=${businessId} AND id<>${customerId}
    )
    SELECT * FROM contacts WHERE "phoneMatch" OR "emailMatch" ORDER BY id LIMIT 25
  `);
  return matches.rows;
}
