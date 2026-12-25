import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx } from "../../services/audit.js";
import { merchandiseRevenueSql, netRefundSql } from "../../utils/salesReportingAmounts.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { lockCustomerMarketing } from "../customers/customers.service.js";
import { allowedChannelSql, campaignContactDigest, unsubscribeUrl } from "./customerCampaignDispatch.js";
import { normalizedPhoneSql } from "./customerIdentity.js";
import { buildDashboard, type AnalyticsScope } from "./customerAnalytics.js";
import type { SegmentFilter } from "./customerMetrics.js";

type Campaign = {
  id: number; name: string; channel: "email" | "sms" | "whatsapp";
  status: "draft" | "approved" | "cancelled"; filters: SegmentFilter; message: string; created_by: number;
};

const normalizedPhone = normalizedPhoneSql(sql`c.phone`, sql`(SELECT b.country FROM businesses b WHERE b.id=c.business_id)`);

function hasContact(channel: Campaign["channel"]) {
  return channel === "email"
    ? sql`trim(c.email) ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'`
    : sql`${normalizedPhone} IS NOT NULL`;
}

export async function listCampaigns(businessId: number, locationId: number) {
  const result = await db.execute(sql`
    SELECT cm.id, cm.name, cm.channel, cm.status, cm.filters, cm.promotion_id AS "promotionId",
      count(a.customer_id)::int AS audience,
      count(a.prepared_at)::int AS prepared,cm.scheduled_at AS "scheduledAt",cm.unit_cost_minor AS "unitCost",
      count(a.customer_id) FILTER (WHERE a.outcome='accepted')::int AS accepted,
      count(a.customer_id) FILTER (WHERE a.outcome='simulated')::int AS simulated,
      count(a.customer_id) FILTER (WHERE a.outcome IN ('failed','uncertain'))::int AS "needsReview",
      count(a.customer_id) FILTER (WHERE a.outcome='skipped')::int AS skipped,
      count(a.customer_id) FILTER (WHERE c.marketing_opt_in AND ${allowedChannelSql(sql`cm.channel`)} AND (
        (cm.channel='email' AND ${hasContact("email")}) OR (cm.channel<>'email' AND ${hasContact("sms")})
      ))::int AS "currentlyConsented"
    FROM crm_campaigns cm
    LEFT JOIN crm_campaign_audience a ON a.business_id=cm.business_id AND a.campaign_id=cm.id
    LEFT JOIN customers c ON c.business_id=a.business_id AND c.id=a.customer_id
    WHERE cm.business_id=${businessId} AND cm.location_id=${locationId}
    GROUP BY cm.id ORDER BY cm.id DESC LIMIT 50
  `);
  return result.rows;
}

export async function createCampaign(businessId: number, locationId: number, actor: number, data: Pick<Campaign, "name" | "channel" | "filters" | "message"> & { promotionId?: number | undefined }) {
  return db.transaction(async (tx) => {
    if (data.promotionId) {
      const offer = await tx.execute(sql`
        SELECT id FROM pricing_promotions WHERE id=${data.promotionId} AND business_id=${businessId}
          AND location_id=${locationId} AND crm_audience_required FOR KEY SHARE
      `);
      if (!offer.rows.length) throw new BadRequestError("Select a targeted promotion at this location.");
    }
    const result = await tx.execute<{ id: number }>(sql`
      INSERT INTO crm_campaigns (business_id, location_id, created_by, name, channel, filters, message, promotion_id)
      VALUES (${businessId},${locationId},${actor},${data.name},${data.channel},${JSON.stringify(data.filters)}::jsonb, ${data.message}, ${data.promotionId ?? null})
      RETURNING id
    `);
    const id = result.rows[0]!.id;
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: actor, action: "customer.campaign_created", entityType: "crm_campaign", entityId: id });
    return id;
  });
}

async function readCampaign(businessId: number, locationId: number, id: number) {
  const result = await db.execute<Campaign>(sql`
    SELECT * FROM crm_campaigns WHERE id=${id} AND business_id=${businessId} AND location_id=${locationId}
  `);
  if (!result.rows[0]) throw new NotFoundError("Campaign unavailable.");
  return result.rows[0];
}

async function selectAudience(scope: AnalyticsScope, campaign: Campaign, inactivityDays: number) {
  const { selected } = await buildDashboard(scope, false, 30, inactivityDays, campaign.filters);
  return selected.map(({ id }) => id);
}

export async function previewCampaign(scope: AnalyticsScope, locationId: number, id: number, inactivityDays: number) {
  const campaign = await readCampaign(scope.businessId, locationId, id);
  const ids = await selectAudience(scope, campaign, inactivityDays);
  const result = await db.execute<{ eligible: number }>(sql`
    SELECT count(*)::int AS eligible FROM customers c
    WHERE c.business_id=${scope.businessId} AND c.id IN (SELECT value::int FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
      AND c.marketing_opt_in AND ${allowedChannelSql(sql`${campaign.channel}`)} AND ${hasContact(campaign.channel)}
  `);
  return { matched: ids.length, eligible: result.rows[0]?.eligible ?? 0 };
}

export async function changeCampaign(
  scope: AnalyticsScope, locationId: number, actor: number, id: number, cancel: boolean, inactivityDays: number,
) {
  const businessId = scope.businessId;
  const campaign = await readCampaign(businessId, locationId, id);
  const ids = cancel ? [] : await selectAudience(scope, campaign, inactivityDays);
  const status = cancel ? "cancelled" : "approved";
  await db.transaction(async (tx) => {
    const update = await tx.execute(sql`
      UPDATE crm_campaigns SET status=${status}
      WHERE id=${id} AND business_id=${businessId} AND location_id=${locationId}
        AND ${cancel ? sql`status IN ('draft', 'approved', 'scheduled')` : sql`status='draft'`} RETURNING id
    `);
    if (!update.rows.length) throw new ConflictError("This campaign has already changed status.");
    if (!cancel) {
      await tx.execute(sql`
        INSERT INTO crm_campaign_audience (business_id, campaign_id, customer_id)
        SELECT c.business_id, ${id}, c.id FROM customers c
        WHERE c.business_id=${businessId}
          AND c.id IN (SELECT value::int FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
          AND c.marketing_opt_in AND ${allowedChannelSql(sql`${campaign.channel}`)} AND ${hasContact(campaign.channel)} ORDER BY c.id FOR SHARE OF c
      `);
    }
    await recordAuditInTx(tx, {
      businessId, locationId, actorUserId: actor, entityType: "crm_campaign", entityId: id, action: "customer.campaign_" + status,
    });
  });
}

export async function getCampaignPerformance(businessId: number, locationId: number, id: number) {
  await readCampaign(businessId, locationId, id);
  const result = await db.execute<{ associatedOrders: number; netSales: string | null }>(sql`
    SELECT count(*)::int AS "associatedOrders", round(sum(${merchandiseRevenueSql} - coalesce(refunds.total, 0)) * 100)::text AS "netSales"
    FROM crm_campaigns cm
    JOIN crm_campaign_audience a ON a.business_id=cm.business_id AND a.campaign_id=cm.id
    JOIN promotion_usage u ON u.business_id=cm.business_id AND u.promotion_id=cm.promotion_id AND u.customer_id=a.customer_id
    JOIN sales s ON s.business_id=u.business_id AND s.id=u.sale_id AND s.location_id=cm.location_id
    LEFT JOIN LATERAL (
      SELECT sum(${netRefundSql(sql`r.refund_total`, sql`s.vat`, sql`s.final_total`)}) AS total
      FROM sale_refunds r WHERE r.business_id=s.business_id AND r.sale_id=s.id
    ) refunds ON true
    WHERE cm.business_id=${businessId} AND cm.location_id=${locationId} AND cm.id=${id}
      AND s.status IN ('completed', 'refunded') AND u.used_at >= coalesce(a.prepared_at, CASE WHEN a.outcome='accepted' THEN a.claimed_at END)
      AND u.used_at < coalesce(a.prepared_at, CASE WHEN a.outcome='accepted' THEN a.claimed_at END) + interval '30 days'
  `);
  const row = result.rows[0]!;
  return { associatedOrders: row.associatedOrders, netSales: row.netSales == null ? null : Number(row.netSales) };
}

export async function listManualRecipients(businessId: number, locationId: number, campaignId: number) {
  const campaign = await readCampaign(businessId, locationId, campaignId);
  if (campaign.status !== "approved") throw new ConflictError("Approve the campaign first.");
  const result = await db.execute<{ id: number; name: string }>(sql`
    SELECT c.id, c.name FROM crm_campaign_audience a
    JOIN crm_campaigns cm ON cm.business_id=a.business_id AND cm.id=a.campaign_id
    JOIN customers c ON c.business_id=a.business_id AND c.id=a.customer_id
    WHERE a.business_id=${businessId} AND a.campaign_id=${campaignId} AND a.prepared_at IS NULL
      AND cm.location_id=${locationId} AND cm.status='approved' AND c.marketing_opt_in AND ${allowedChannelSql(sql`${campaign.channel}`)} AND ${hasContact(campaign.channel)}
    ORDER BY c.id LIMIT 50
  `);
  return result.rows;
}

export async function prepareManualMessage(businessId: number, locationId: number, actor: number, campaignId: number, customerId: number) {
  return db.transaction(async (tx) => {
    const locked = await tx.execute<Campaign>(sql`
      SELECT * FROM crm_campaigns WHERE id=${campaignId} AND business_id=${businessId}
        AND location_id=${locationId} AND status='approved' FOR UPDATE
    `);
    const campaign = locked.rows[0];
    if (!campaign) throw new ConflictError("This campaign is unavailable for contact preparation.");
    await lockCustomerMarketing(tx, customerId);
    const result = await tx.execute<{ email: string | null; phone: string | null }>(sql`
      SELECT lower(trim(c.email)) AS email, ${normalizedPhone} AS phone FROM crm_campaign_audience a
      JOIN customers c ON c.business_id=a.business_id AND c.id=a.customer_id
      WHERE a.business_id=${businessId} AND a.campaign_id=${campaignId} AND a.customer_id=${customerId}
        AND a.prepared_at IS NULL AND c.marketing_opt_in AND ${allowedChannelSql(sql`${campaign.channel}`)} AND ${hasContact(campaign.channel)}
      FOR UPDATE OF c, a
    `);
    const contact = result.rows[0];
    if (!contact) throw new ConflictError("This customer is no longer eligible or their message was already prepared.");
    const recent = await tx.execute(sql`
      SELECT 1 FROM crm_campaign_audience
      WHERE business_id=${businessId} AND customer_id=${customerId} AND prepared_at > now() - interval '24 hours'
      UNION ALL SELECT 1 FROM comm_messages WHERE business_id=${businessId} AND customer_id=${customerId}
        AND message_class='marketing' AND created_at > now() - interval '24 hours' LIMIT 1
    `);
    if (recent.rows.length) throw new ConflictError("This customer has reached the daily campaign contact limit.");
    const digest = campaignContactDigest(campaign.channel, campaign.channel === "email" ? contact.email! : contact.phone!);
    const duplicate = await tx.execute(sql`SELECT 1 FROM crm_campaign_audience
      WHERE business_id=${businessId} AND campaign_id=${campaignId} AND contact_digest=${digest}`);
    if (duplicate.rows.length) throw new ConflictError("A message has already been prepared for this contact address.");
    await tx.execute(sql`
      UPDATE crm_campaign_audience SET prepared_at=clock_timestamp(),contact_digest=${digest}
      WHERE business_id=${businessId} AND campaign_id=${campaignId} AND customer_id=${customerId}
    `);
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: actor, entityType: "crm_campaign",
      entityId: campaignId, action: "customer.campaign_message_prepared", metadata: { customerId, channel: campaign.channel },
    });
    const optOut = process.env.CRM_PUBLIC_API_ORIGIN ? "\n\nMarketing opt-out: " + unsubscribeUrl(businessId, customerId) : "";
    const body = encodeURIComponent(campaign.message + optOut);
    const uri = campaign.channel === "email"
      ? "mailto:" + encodeURIComponent(contact.email!) + "?subject=" + encodeURIComponent(campaign.name) + "&body=" + body
      : campaign.channel === "sms" ? "sms:" + contact.phone! + "?body=" + body
        : "https://wa.me/" + contact.phone!.slice(1) + "?text=" + body;
    return { uri, channel: campaign.channel };
  });
}
