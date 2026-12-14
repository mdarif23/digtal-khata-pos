import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { env } from "../../config/env.js";
import { getEntitlements } from "../../services/entitlements.js";
import { deliverCampaignMessage, hasCampaignProvider } from "../../services/comms.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { computeSubscriptionState } from "../../utils/subscription.js";
import { BadRequestError, ConflictError } from "../../utils/handleError.js";
import { lockCustomerMarketing } from "../customers/customers.service.js";
import { normalizedPhoneSql } from "./customerIdentity.js";

type Channel = "email" | "sms" | "whatsapp";
type Claim = { business_id: number; campaign_id: number; customer_id: number };
type Campaign = { location_id: number; name: string; channel: Channel; message: string; scheduled_by: number };
const DAY = 86_400_000;

function unsubscribeOrigin() {
  const raw = process.env.CRM_PUBLIC_API_ORIGIN;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && raw === url.origin ? url.origin : null;
  } catch { return null; }
}

function sign(value: string) {
  return createHmac("sha256", env.jwtSecret).update("crm-unsubscribe-v1:" + value).digest("hex");
}

export function campaignContactDigest(channel: string, recipient: string) {
  return createHmac("sha256", env.jwtSecret).update("crm-contact-v1:" + channel + ":" + recipient).digest("hex");
}

export function unsubscribeUrl(businessId: number, customerId: number, now = Date.now()) {
  const origin = unsubscribeOrigin();
  if (!origin) throw new BadRequestError("Configure the public HTTPS CRM opt-out origin before scheduling.");
  const value = [businessId, customerId, Math.floor(now / DAY) + 730].join(".");
  return origin + "/api/customer-intelligence/unsubscribe/" + value + "." + sign(value);
}

export function parseUnsubscribeToken(token: string) {
  const bits = /^(\d{1,10})\.(\d{1,10})\.(\d{1,8})\.([a-f0-9]{64})$/.exec(token);
  if (!bits || !timingSafeEqual(Buffer.from(bits[4]!, "hex"), Buffer.from(sign(bits.slice(1, 4).join(".")), "hex"))) {
    throw new BadRequestError("This marketing opt-out link is invalid.");
  }
  const [, businessId, customerId, through] = bits;
  if (Number(through) < Math.floor(Date.now() / DAY)) throw new BadRequestError("This marketing opt-out link has expired.");
  return { businessId: Number(businessId), customerId: Number(customerId) };
}

export const allowedChannelSql = (channel: ReturnType<typeof sql>) => sql`
  NOT EXISTS (SELECT 1 FROM crm_contact_preferences cp WHERE cp.business_id=c.business_id AND cp.customer_id=c.id
    AND (cp.suppressed OR (cp.preferred_channel IS NOT NULL AND cp.preferred_channel<>${channel})))
`;

export async function saveContactPreference(businessId: number, customerId: number, actor: number, preferred: Channel | null, suppressed: boolean) {
  return db.transaction(async (tx) => {
    await lockCustomerMarketing(tx, customerId);
    const locked = await tx.execute(sql`SELECT id FROM customers WHERE business_id=${businessId} AND id=${customerId} FOR UPDATE`);
    if (!locked.rows.length) throw new BadRequestError("Customer unavailable.");
    await tx.execute(sql`
      INSERT INTO crm_contact_preferences (business_id,customer_id,preferred_channel,suppressed)
      VALUES (${businessId},${customerId},${preferred},${suppressed})
      ON CONFLICT (business_id,customer_id) DO UPDATE SET preferred_channel=excluded.preferred_channel,suppressed=excluded.suppressed
    `);
    await recordAuditInTx(tx, { businessId, actorUserId: actor, action: "customer.marketing_preference_updated",
      entityType: "customer", entityId: customerId, metadata: { preferred, suppressed } });
  });
}

export async function scheduleCampaign(businessId: number, locationId: number, actor: number, id: number, at: Date, unitCost: number | null) {
  if (at.getTime() > Date.now() + 90 * DAY) throw new BadRequestError("Choose a campaign date within 90 days.");
  if (!unsubscribeOrigin()) throw new BadRequestError("Configure the public HTTPS CRM opt-out origin before scheduling.");
  const campaign = await db.execute<{ channel: Channel }>(sql`
    SELECT channel FROM crm_campaigns WHERE business_id=${businessId} AND location_id=${locationId} AND id=${id} AND status='approved'
  `);
  if (!campaign.rows[0]) throw new ConflictError("Only approved campaigns can be scheduled.");
  if (!await hasCampaignProvider(businessId, campaign.rows[0].channel)) {
    throw new BadRequestError("Configure an eligible provider for this channel or use manual preparation.");
  }
  await db.transaction(async (tx) => {
    const changed = await tx.execute(sql`
      UPDATE crm_campaigns SET status='scheduled',scheduled_at=${at},scheduled_by=${actor},unit_cost_minor=${unitCost}
      WHERE business_id=${businessId} AND location_id=${locationId} AND id=${id} AND status='approved' RETURNING id
    `);
    if (!changed.rows.length) throw new ConflictError("Only approved campaigns can be scheduled.");
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: actor, action: "customer.campaign_scheduled",
      entityType: "crm_campaign", entityId: id, metadata: { scheduledAt: at.toISOString(), unitCost } });
  });
}

async function senderCanDispatch(tx: Tx, businessId: number, campaign: Campaign) {
  const { plan, subscription } = await getEntitlements(businessId, tx);
  if (plan?.features?.advancedReports !== true || computeSubscriptionState(subscription).accessMode !== "full") return false;
  const access = await tx.execute(sql`
    SELECT 1 FROM business_memberships m JOIN roles r ON r.id=m.role_id
    JOIN users u ON u.id=m.user_id AND u.is_active
    JOIN businesses b ON b.id=m.business_id AND b.status='active'
    JOIN locations loc ON loc.business_id=m.business_id AND loc.id=${campaign.location_id} AND loc.status='active'
    WHERE m.business_id=${businessId} AND m.user_id=${campaign.scheduled_by} AND m.status='active'
      AND (r.slug='owner' OR (
        EXISTS (SELECT 1 FROM user_location_assignments x WHERE x.business_id=m.business_id AND x.user_id=m.user_id AND x.location_id=loc.id)
        AND (SELECT count(DISTINCT p.key) FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id
          WHERE (rp.role_id=m.role_id OR rp.role_id IN (SELECT ur.role_id FROM user_roles ur WHERE ur.business_id=m.business_id AND ur.user_id=m.user_id))
          AND p.key IN ('comms.manage','customers.intelligence.campaigns','customers.intelligence.approve_campaigns','customers.view','reports.sales.view'))=5
      ))
  `);
  return access.rows.length > 0;
}

async function deliverClaim(claim: Claim, now: Date) {
  const { business_id: businessId, campaign_id: campaignId, customer_id: customerId } = claim;
  await db.transaction(async (tx) => {
    const locked = await tx.execute<Campaign>(sql`
      SELECT location_id, name, channel, message, scheduled_by FROM crm_campaigns
      WHERE business_id=${businessId} AND id=${campaignId} AND status='scheduled' FOR UPDATE
    `);
    const campaign = locked.rows[0];
    await lockCustomerMarketing(tx, customerId);
    const phone = normalizedPhoneSql(sql`c.phone`, sql`b.country`);
    const contact = await tx.execute<{ id: number; recipient: string | null; opted_in: boolean; eligible: boolean }>(sql`
      SELECT c.id, ${campaign?.channel === "email" ? sql`CASE WHEN trim(c.email) ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' THEN lower(trim(c.email)) END` : phone} AS recipient,
        c.marketing_opt_in AS opted_in, ${allowedChannelSql(sql`${campaign?.channel ?? ""}`)} AS eligible
      FROM crm_campaign_audience a JOIN customers c ON c.business_id=a.business_id AND c.id=a.customer_id
      JOIN businesses b ON b.id=c.business_id
      WHERE a.business_id=${businessId} AND a.campaign_id=${campaignId} AND a.customer_id=${customerId}
        AND a.outcome IS NULL AND a.claimed_at IS NOT NULL FOR UPDATE OF a
    `);
    const recipient = contact.rows[0];
    if (!recipient) return;
    const priorContact = await tx.execute(sql`
      SELECT 1 FROM crm_campaign_audience a WHERE a.business_id=${businessId} AND a.customer_id=${customerId}
        AND a.campaign_id<>${campaignId}
        AND greatest(a.prepared_at, CASE WHEN a.outcome IN ('accepted','uncertain','simulated') THEN a.claimed_at END)>now()-interval '24 hours'
      UNION ALL SELECT 1 FROM comm_messages WHERE business_id=${businessId} AND customer_id=${customerId}
        AND message_class='marketing' AND created_at>now()-interval '24 hours' LIMIT 1
    `);
    const secureRecipient = recipient.recipient;
    const digest = secureRecipient && campaign ? campaignContactDigest(campaign.channel, secureRecipient) : null;
    const duplicate = digest === null ? null : await tx.execute(sql`
      SELECT 1 FROM crm_campaign_audience WHERE business_id=${businessId} AND campaign_id=${campaignId} AND contact_digest=${digest}
    `);
    const result = campaign && recipient.opted_in && recipient.eligible && secureRecipient && !priorContact.rows.length && !duplicate?.rows.length
      && await senderCanDispatch(tx, businessId, campaign)
      ? await deliverCampaignMessage(tx, {
        businessId, customerId, campaignId, channel: campaign.channel, recipient: secureRecipient,
        subject: campaign.name, body: campaign.message + "\n\nMarketing opt-out: " + unsubscribeUrl(businessId, customerId, now.getTime()),
      })
      : { outcome: "skipped" as const, messageId: undefined, reason: "recipient_or_sender_ineligible" };
    await tx.execute(sql`
      UPDATE crm_campaign_audience SET outcome=${result.outcome},message_id=${result.messageId ?? null},outcome_reason=${result.reason ?? null},
        contact_digest=${["accepted","uncertain","simulated"].includes(result.outcome) ? digest : null}
      WHERE business_id=${businessId} AND campaign_id=${campaignId} AND customer_id=${customerId}
    `);
    if (campaign) await recordAuditInTx(tx, { businessId, locationId: campaign.location_id, actorUserId: campaign.scheduled_by,
      action: "customer.campaign_attempt_recorded", entityType: "crm_campaign", entityId: campaignId,
      metadata: { customerId, outcome: result.outcome } });
  });
}

export async function runCampaignDispatch(now = new Date(), businessId?: number) {
  if (!unsubscribeOrigin()) return 0;
  // A crashed worker may already have contacted the provider. Preserve an
  // unknown outcome for reconciliation rather than automatically resending.
  await db.execute(sql`
    WITH stale AS (
      SELECT campaign_id,customer_id FROM crm_campaign_audience
      WHERE outcome IS NULL AND claimed_at < clock_timestamp()-interval '5 minutes'
        AND ${businessId === undefined ? sql`true` : sql`business_id=${businessId}`}
      ORDER BY claimed_at LIMIT 100 FOR UPDATE SKIP LOCKED
    )
    UPDATE crm_campaign_audience a SET outcome='uncertain',outcome_reason='worker_interrupted'
    FROM stale WHERE a.campaign_id=stale.campaign_id AND a.customer_id=stale.customer_id
  `);
  let processed = 0;
  for (; processed < 20; processed++) {
    const claim = await db.execute<Claim>(sql`
      WITH next AS (
        SELECT a.campaign_id,a.customer_id FROM crm_campaign_audience a
        JOIN crm_campaigns cm ON cm.business_id=a.business_id AND cm.id=a.campaign_id
        JOIN businesses b ON b.id=a.business_id
        WHERE cm.status='scheduled' AND cm.scheduled_at<=${now}
          AND ${businessId === undefined ? sql`true` : sql`a.business_id=${businessId}`}
          AND extract(hour FROM ${now}::timestamptz AT TIME ZONE b.timezone) BETWEEN 9 AND 19
          AND a.prepared_at IS NULL AND a.claimed_at IS NULL AND a.outcome IS NULL
        ORDER BY cm.scheduled_at,a.campaign_id,a.customer_id LIMIT 1 FOR UPDATE OF a SKIP LOCKED
      )
      UPDATE crm_campaign_audience a SET claimed_at=clock_timestamp() FROM next
      WHERE a.campaign_id=next.campaign_id AND a.customer_id=next.customer_id
      RETURNING a.business_id,a.campaign_id,a.customer_id
    `);
    if (!claim.rows[0]) break;
    try { await deliverClaim(claim.rows[0], now); }
    catch { console.error("CRM campaign claim could not be reconciled.", { campaignId: claim.rows[0].campaign_id }); }
  }
  await db.execute(sql`
    UPDATE crm_campaigns cm SET status='completed'
    WHERE cm.status='scheduled' AND cm.scheduled_at<=${now}
      AND ${businessId === undefined ? sql`true` : sql`cm.business_id=${businessId}`}
      AND NOT EXISTS (SELECT 1 FROM crm_campaign_audience a WHERE a.campaign_id=cm.id AND a.prepared_at IS NULL AND a.outcome IS NULL)
  `);
  return processed;
}
