import { sql } from "drizzle-orm";
import { bigint, boolean, uuid, date, check, foreignKey, index, uniqueIndex, integer, jsonb, pgTable, primaryKey, serial, timestamp, unique, varchar } from "drizzle-orm/pg-core";
import { commMessages } from "./comms.js";
import { businesses } from "./businesses.js";
import { customers } from "./customers.js";
import { integrations } from "./integrations.js";
import { locations } from "./locations.js";
import { shoppers } from "./shoppers.js";
import { pricingPromotions } from "./pricing.js";
import { users } from "./users.js";
import type { SegmentFilter } from "../../modules/customerIntelligence/customerMetrics.js";

export const crmCustomerLinks = pgTable("crm_customer_links", {
  businessId: integer("business_id").notNull(),
  sourceId: integer("source_id").notNull(),
  targetId: integer("target_id").notNull(),
  linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.businessId, t.sourceId], name: "crm_customer_links_pkey" }),
  foreignKey({ columns: [t.sourceId, t.businessId], foreignColumns: [customers.id, customers.businessId], name: "crm_customer_links_source_id_business_id_fkey" }),
  foreignKey({ columns: [t.targetId, t.businessId], foreignColumns: [customers.id, customers.businessId], name: "crm_customer_links_target_id_business_id_fkey" }),
  check("crm_customer_links_check", sql`${t.sourceId} <> ${t.targetId}`),
  index("crm_customer_links_target_idx").on(t.businessId, t.targetId),
]);

export const crmShopperLinks = pgTable("crm_shopper_links", {
  businessId: integer("business_id").notNull().references(() => businesses.id),
  shopperId: integer("shopper_id").notNull().references(() => shoppers.id, { onDelete: "cascade" }),
  customerId: integer("customer_id").notNull(),
}, (t) => [
  primaryKey({ columns: [t.businessId, t.shopperId], name: "crm_shopper_links_pkey" }),
  foreignKey({ columns: [t.customerId, t.businessId], foreignColumns: [customers.id, customers.businessId], name: "crm_shopper_links_customer_id_business_id_fkey" }),
]);

export const crmSegments = pgTable("crm_segments", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  name: varchar({ length: 100 }).notNull(),
  filters: jsonb().$type<SegmentFilter>().notNull(),
}, (t) => [unique("crm_segments_business_id_name_key").on(t.businessId, t.name)]);

export const crmCampaigns = pgTable("crm_campaigns", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id),
  locationId: integer("location_id").notNull(),
  name: varchar({ length: 100 }).notNull(),
  channel: varchar({ length: 16 }).notNull(),
  status: varchar({ length: 16 }).notNull().default("draft"),
  filters: jsonb().$type<SegmentFilter>().notNull(),
  message: varchar({ length: 1000 }).notNull(),
  promotionId: integer("promotion_id"),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
  scheduledBy: integer("scheduled_by").references(() => users.id),
  unitCostMinor: integer("unit_cost_minor"),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("crm_campaigns_id_business_id_key").on(t.id, t.businessId),
  foreignKey({ columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId], name: "crm_campaigns_location_id_business_id_fkey" }),
  check("crm_campaigns_channel_check", sql`${t.channel} IN ('email', 'sms', 'whatsapp')`),
  check("crm_campaigns_status_check", sql`${t.status} IN ('draft', 'approved', 'scheduled', 'completed', 'cancelled')`),
  check("crm_campaigns_unit_cost_minor_check", sql`${t.unitCostMinor} >= 0`),
  index("crm_campaign_dispatch_idx").on(t.scheduledAt, t.id).where(sql`${t.status}='scheduled'`),
  // The migration sets only promotion_id to NULL when the promotion is deleted.
  foreignKey({ columns: [t.promotionId, t.businessId], foreignColumns: [pricingPromotions.id, pricingPromotions.businessId], name: "crm_campaigns_promotion_fkey" }),
  index("crm_campaigns_scope_idx").on(t.businessId, t.locationId, t.id.desc()),
]);

export const crmCampaignAudience = pgTable("crm_campaign_audience", {
  businessId: integer("business_id").notNull(),
  campaignId: integer("campaign_id").notNull(),
  customerId: integer("customer_id").notNull(),
  preparedAt: timestamp("prepared_at", { withTimezone: true }),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  outcome: varchar({ length: 20 }),
  messageId: integer("message_id").references(() => commMessages.id),
  outcomeReason: varchar("outcome_reason", { length: 64 }),
  contactDigest: varchar("contact_digest", { length: 64 }),
}, (t) => [
  primaryKey({ columns: [t.campaignId, t.customerId], name: "crm_campaign_audience_pkey" }),
  check("crm_campaign_audience_outcome_check", sql`${t.outcome} IN ('accepted','failed','skipped','uncertain','simulated')`),
  uniqueIndex("crm_campaign_recipient_digest_idx").on(t.campaignId,t.contactDigest).where(sql`${t.contactDigest} IS NOT NULL`),
  index("crm_campaign_open_audience_idx").on(t.campaignId,t.customerId)
    .where(sql`${t.preparedAt} IS NULL AND ${t.claimedAt} IS NULL AND ${t.outcome} IS NULL`),
  index("crm_campaign_audience_contact_idx").on(t.businessId, t.customerId, t.preparedAt.desc()).where(sql`${t.preparedAt} IS NOT NULL`),
  foreignKey({ columns: [t.campaignId, t.businessId], foreignColumns: [crmCampaigns.id, crmCampaigns.businessId], name: "crm_campaign_audience_campaign_id_business_id_fkey" }),
  foreignKey({ columns: [t.customerId, t.businessId], foreignColumns: [customers.id, customers.businessId], name: "crm_campaign_audience_customer_id_business_id_fkey" }),
]);

export const crmOfferAudience = pgTable("crm_offer_audience", {
  businessId: integer("business_id").notNull(),
  promotionId: integer("promotion_id").notNull(),
  customerId: integer("customer_id").notNull(),
}, (t) => [
  primaryKey({ columns: [t.businessId, t.promotionId, t.customerId], name: "crm_offer_audience_pkey" }),
  foreignKey({ columns: [t.promotionId, t.businessId], foreignColumns: [pricingPromotions.id, pricingPromotions.businessId], name: "crm_offer_audience_promotion_id_business_id_fkey" }).onDelete("cascade"),
  foreignKey({ columns: [t.customerId, t.businessId], foreignColumns: [customers.id, customers.businessId], name: "crm_offer_audience_customer_id_business_id_fkey" }),
]);

export const crmPredictionSnapshots = pgTable("crm_prediction_snapshots", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  customerId: integer("customer_id").notNull(),
  model: varchar({ length: 30 }).notNull(),
  asOf: date("as_of").notNull(),
  purchaseFrom: date("purchase_from").notNull(),
  purchaseTo: date("purchase_to").notNull(),
  observations: integer().notNull(),
  revenue90dMinor: bigint("revenue_90d_minor", { mode: "bigint" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("crm_prediction_snapshots_business_id_location_id_customer_i_key").on(t.businessId, t.locationId, t.customerId, t.model, t.asOf),
  foreignKey({ columns: [t.customerId, t.businessId], foreignColumns: [customers.id, customers.businessId], name: "crm_prediction_snapshots_customer_id_business_id_fkey" }),
  foreignKey({ columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId], name: "crm_prediction_snapshots_location_id_business_id_fkey" }),
  check("crm_prediction_snapshots_observations_check", sql`${t.observations} >= 3`),
  check("crm_prediction_snapshots_check", sql`${t.purchaseFrom} <= ${t.purchaseTo}`),
]);

export const crmExternalCustomerLinks = pgTable("crm_external_customer_links", {
  businessId: integer("business_id").notNull(),
  integrationId: integer("integration_id").notNull(),
  externalCustomerId: varchar("external_customer_id", { length: 32 }).notNull(),
  customerId: integer("customer_id").notNull(),
  evidence: varchar({ length: 240 }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.businessId,t.integrationId,t.externalCustomerId], name: "crm_external_customer_links_pkey" }),
  foreignKey({ columns: [t.integrationId,t.businessId], foreignColumns: [integrations.id,integrations.businessId], name: "crm_external_customer_links_integration_id_business_id_fkey" }).onDelete("cascade"),
  foreignKey({ columns: [t.customerId,t.businessId], foreignColumns: [customers.id,customers.businessId], name: "crm_external_customer_links_customer_id_business_id_fkey" }),
]);

export const crmContactPreferences = pgTable("crm_contact_preferences", {
  businessId: integer("business_id").notNull(),
  customerId: integer("customer_id").notNull(),
  preferredChannel: varchar("preferred_channel", { length: 16 }),
  suppressed: boolean().notNull().default(false),
}, (t) => [
  primaryKey({ columns: [t.businessId,t.customerId], name: "crm_contact_preferences_pkey" }),
  foreignKey({ columns: [t.customerId,t.businessId], foreignColumns: [customers.id,customers.businessId], name: "crm_contact_preferences_customer_id_business_id_fkey" }),
  check("crm_contact_preferences_preferred_channel_check", sql`${t.preferredChannel} IN ('email','sms','whatsapp')`),
]);

export const crmReferralCodes = pgTable("crm_referral_codes", {
  businessId: integer("business_id").notNull(),
  customerId: integer("customer_id").notNull(),
  code: uuid().notNull().defaultRandom().unique("crm_referral_codes_code_key"),
}, (t) => [
  primaryKey({ columns: [t.businessId,t.customerId], name: "crm_referral_codes_pkey" }),
  foreignKey({ columns: [t.customerId,t.businessId], foreignColumns: [customers.id,customers.businessId], name: "crm_referral_codes_customer_id_business_id_fkey" }),
]);

export const crmAcquisitions = pgTable("crm_acquisitions", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  customerId: integer("customer_id").notNull(),
  source: varchar({ length: 24 }).notNull(),
  evidence: varchar({ length: 240 }).notNull(),
  referredBy: integer("referred_by"),
  minimumMinor: integer("minimum_minor"),
  returnDays: integer("return_days"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("crm_acquisitions_business_id_customer_id_key").on(t.businessId,t.customerId),
  index("crm_acquisition_scope_idx").on(t.businessId,t.locationId,t.source,t.customerId),
  foreignKey({ columns: [t.customerId,t.businessId], foreignColumns: [customers.id,customers.businessId], name: "crm_acquisitions_customer_id_business_id_fkey" }),
  foreignKey({ columns: [t.referredBy,t.businessId], foreignColumns: [customers.id,customers.businessId], name: "crm_acquisitions_referred_by_business_id_fkey" }),
  foreignKey({ columns: [t.locationId,t.businessId], foreignColumns: [locations.id,locations.businessId], name: "crm_acquisitions_location_id_business_id_fkey" }),
  check("crm_acquisitions_source_check", sql`${t.source} IN ('physical_store','website','facebook','google','referral','organic_search','direct','marketplace','salesperson','other')`),
  check("crm_acquisitions_check", sql`${t.referredBy} IS NULL OR ${t.referredBy}<>${t.customerId}`),
  check("crm_referral_terms_required", sql`${t.source}<>'referral' OR (${t.minimumMinor} IS NOT NULL AND ${t.returnDays} IS NOT NULL)`),
  check("crm_acquisitions_check1", sql`(${t.source}='referral' AND ${t.referredBy} IS NOT NULL AND ${t.minimumMinor} > 0 AND ${t.returnDays} BETWEEN 1 AND 120)
    OR (${t.source}<>'referral' AND ${t.referredBy} IS NULL AND ${t.minimumMinor} IS NULL AND ${t.returnDays} IS NULL)`),
]);

export const crmAcquisitionSpend = pgTable("crm_acquisition_spend", {
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  month: date().notNull(),
  source: varchar({ length: 24 }).notNull(),
  amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
  evidence: varchar({ length: 240 }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.businessId,t.locationId,t.month,t.source], name: "crm_acquisition_spend_pkey" }),
  foreignKey({ columns: [t.locationId,t.businessId], foreignColumns: [locations.id,locations.businessId], name: "crm_acquisition_spend_location_id_business_id_fkey" }),
  check("crm_acquisition_spend_month_check", sql`extract(day FROM ${t.month})=1`),
  check("crm_acquisition_spend_source_check", sql`${t.source} IN ('physical_store','website','facebook','google','referral','organic_search','direct','marketplace','salesperson','other')`),
  check("crm_acquisition_spend_amount_minor_check", sql`${t.amountMinor}>=0`),
]);

export const crmFeedback = pgTable("crm_feedback", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  customerId: integer("customer_id").notNull(),
  category: varchar({ length: 20 }).notNull(),
  rating: integer(),
  note: varchar({ length: 1000 }).notNull(),
  status: varchar({ length: 16 }).notNull().default("open"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("crm_feedback_status_check", sql`${t.status} IN ('open','resolved')`),
  check("crm_feedback_category_check", sql`${t.category} IN ('suggestion', 'complaint', 'praise')`),
  check("crm_feedback_rating_check", sql`${t.rating} BETWEEN 1 AND 5`),
  foreignKey({ columns: [t.customerId, t.businessId], foreignColumns: [customers.id, customers.businessId], name: "crm_feedback_customer_id_business_id_fkey" }),
  foreignKey({ columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId], name: "crm_feedback_location_id_business_id_fkey" }),
  index("crm_feedback_scope_idx").on(t.businessId, t.locationId, t.customerId, t.id.desc()),
]);
