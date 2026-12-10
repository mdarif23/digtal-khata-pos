import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, serial, text, timestamp, unique, varchar } from "drizzle-orm/pg-core";
import { locations } from "./locations.js";
import { purchases } from "./purchases.js";
import { suppliers } from "./suppliers.js";
import { users } from "./users.js";

export type RequestedItem = { variantId: number; label: string; baseUnit: string; baseUnitId: number | null; quantity: number };
export type QuotedItem = {
  variantId: number;
  label: string;
  quantity: number;
  uomConversionId: number | null;
  unitName: string;
  unitId: number;
  baseUnitId: number | null;
  factor: number;
  baseQuantity: number;
  unitPrice: number;
  appliedUnitPrice: number;
  discount: number;
  tax: number;
  recoverableTax: number;
  tiers: { minimumQuantity: number; unitPrice: number }[];
};
export type QuotationTerms = {
  reference: string;
  quotedOn: string;
  validThrough: string;
  expectedDeliveryDate: string | null;
  paymentTerms: string | null;
  documentUrl: string | null;
  notes: string | null;
  orderDiscount: number;
  orderTax: number;
  recoverableOrderTax: number;
  shipping: number;
  items: QuotedItem[];
};

export const supplierQuotationRequests = pgTable("supplier_quotation_requests", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  title: varchar({ length: 120 }).notNull(),
  notes: text(),
  currency: varchar({ length: 3 }).notNull(),
  items: jsonb().$type<RequestedItem[]>().notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  unique("supplier_quotation_requests_scope_uq").on(t.id, t.businessId, t.locationId),
  foreignKey({ name: "supplier_quotation_requests_location_fk", columns: [t.locationId, t.businessId], foreignColumns: [locations.id, locations.businessId] }),
  index("supplier_quotation_requests_location_idx").on(t.businessId, t.locationId, t.id),
]);

export const supplierQuotations = pgTable("supplier_quotations", {
  id: serial().primaryKey(),
  requestId: integer("request_id").notNull(),
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  supplierName: varchar("supplier_name", { length: 100 }).notNull(),
  status: varchar({ length: 20 }).$type<"draft" | "requested" | "received" | "under_review" | "accepted" | "rejected" | "converted">().notNull().default("draft"),
  version: integer().notNull().default(0),
  draftPreparedAt: timestamp("draft_prepared_at", { withTimezone: true }),
  purchaseId: integer("purchase_id"),
}, (t) => [
  unique("supplier_quotations_request_supplier_uq").on(t.requestId, t.supplierId),
  unique("supplier_quotations_scope_uq").on(t.id, t.businessId, t.locationId),
  unique("supplier_quotations_purchase_uq").on(t.purchaseId),
  foreignKey({ name: "supplier_quotations_request_fk", columns: [t.requestId, t.businessId, t.locationId], foreignColumns: [supplierQuotationRequests.id, supplierQuotationRequests.businessId, supplierQuotationRequests.locationId] }),
  foreignKey({ name: "supplier_quotations_supplier_fk", columns: [t.supplierId, t.businessId], foreignColumns: [suppliers.id, suppliers.businessId] }),
  foreignKey({ name: "supplier_quotations_purchase_fk", columns: [t.purchaseId, t.businessId], foreignColumns: [purchases.id, purchases.businessId] }),
  check("supplier_quotations_status_check", sql`(${t.status} IN ('draft','requested') AND ${t.version} = 0 OR ${t.status} IN ('received','under_review','accepted','rejected','converted') AND ${t.version} > 0) AND (${t.status} = 'converted') = (${t.purchaseId} IS NOT NULL)`),
]);

export const supplierQuotationRevisions = pgTable("supplier_quotation_revisions", {
  quotationId: integer("quotation_id").notNull(),
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  version: integer().notNull(),
  terms: jsonb().$type<QuotationTerms>().notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  primaryKey({ name: "supplier_quotation_revisions_pk", columns: [t.quotationId, t.version] }),
  foreignKey({ name: "supplier_quotation_revisions_quote_fk", columns: [t.quotationId, t.businessId, t.locationId], foreignColumns: [supplierQuotations.id, supplierQuotations.businessId, supplierQuotations.locationId] }),
  check("supplier_quotation_revisions_version_check", sql`${t.version} > 0`),
]);

export const supplierQuotationCommunications = pgTable("supplier_quotation_communications", {
  id: serial().primaryKey(),
  quotationId: integer("quotation_id").notNull(),
  businessId: integer("business_id").notNull(),
  locationId: integer("location_id").notNull(),
  channel: varchar({ length: 10 }).$type<"email" | "whatsapp">().notNull(),
  status: varchar({ length: 15 }).$type<"prepared" | "confirmed" | "sending" | "sent" | "failed">().notNull(),
  recipient: text().notNull(),
  message: text().notNull(),
  providerMessageId: text("provider_message_id"),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: "supplier_quotation_communications_quote_fk", columns: [t.quotationId, t.businessId, t.locationId], foreignColumns: [supplierQuotations.id, supplierQuotations.businessId, supplierQuotations.locationId] }),
  index("supplier_quotation_communications_quote_idx").on(t.quotationId, t.id),
  check("supplier_quotation_communications_status_check", sql`(${t.channel} = 'email' AND ${t.status} IN ('sending','sent','failed')) OR (${t.channel} = 'whatsapp' AND ${t.status} IN ('prepared','confirmed'))`),
]);
