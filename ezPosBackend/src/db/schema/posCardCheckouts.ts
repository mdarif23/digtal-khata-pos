import { sql } from "drizzle-orm";
import { check, doublePrecision, foreignKey, index, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import type { CreateSalePayload } from "../../modules/sales/schemas/sales.schema.js";
import { businesses } from "./businesses.js";
import { inventoryStock } from "./inventoryStock.js";

export type QuotedPack={
  index:number;variantId:number;quantity:number;unitPrice:number;
  uomConversionId:number;conversionFactor:number;unit:string;
};
export type QuotationClaim={packs?:QuotedPack[];id:number;version:string;prior:"sent"|"accepted";number:string;total:number};
export type VerifiedCheckoutMethod = "card" | "bangla_qr";

export const posCardCheckouts = pgTable("pos_card_checkouts", {
  businessId: integer("business_id").notNull().references(() => businesses.id),
  checkoutId: uuid("checkout_id").notNull(),
  transactionId: varchar("transaction_id", { length: 30 }).notNull().unique(),
  locationId: integer("location_id").notNull(),
  cashierId: integer("cashier_id").notNull(),
  terminalId: integer("terminal_id"),
  origin: text().notNull(),
  payload: jsonb().$type<CreateSalePayload & { confirmedDeliveryFee?: number; nativeShift?: number; nativeQuotation?: QuotationClaim }>().notNull(),
  allowBelowMinimum: integer("allow_below_minimum").notNull().default(0),
  amount: numeric({ precision: 10, scale: 2, mode: "number" }).notNull(),
  status: varchar({ length: 20 }).$type<"pending" | "failed" | "cancelled" | "review" | "completed" | "refunded">().notNull().default("pending"),
  gatewayUrl: text("gateway_url"),
  paymentMethod: varchar("payment_method", { length: 20 }).$type<VerifiedCheckoutMethod>().notNull().default("card"),
  providerInvoiceId: varchar("provider_invoice_id", { length: 50 }),
  qrPayload: varchar("qr_payload", { length: 500 }),
  providerReference: varchar("provider_reference", { length: 100 }),
  saleId: integer("sale_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  holdExpiresAt: timestamp("hold_expires_at", { withTimezone: true }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  providerAmount: numeric("provider_amount", { precision: 10, scale: 2, mode: "number" }),
  reviewReason: varchar("review_reason", { length: 40 }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewedBy: integer("reviewed_by"),
  refundReference: varchar("refund_reference", { length: 120 }),
  refundNote: text("refund_note"),
}, (t) => [
  unique("pos_card_checkouts_business_checkout_key").on(t.businessId, t.checkoutId),
  check("pos_card_checkouts_payment_method_check", sql`${t.paymentMethod} in ('card','bangla_qr')`),
  index("pos_card_checkouts_review_idx").on(t.businessId, t.createdAt.desc()).where(sql`${t.status} = 'review'`),
  uniqueIndex("pos_card_checkouts_refund_reference_uq").on(t.businessId, t.refundReference)
    .where(sql`${t.refundReference} is not null`),
]);

export const posCardStockHolds = pgTable("pos_card_stock_holds", {
  businessId: integer("business_id").notNull(),
  checkoutId: uuid("checkout_id").notNull(),
  stockId: integer("stock_id").notNull().references(() => inventoryStock.id, { onDelete: "cascade" }),
  quantity: doublePrecision().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.businessId, t.checkoutId, t.stockId] }),
  foreignKey({ columns: [t.businessId, t.checkoutId], foreignColumns: [posCardCheckouts.businessId, posCardCheckouts.checkoutId] })
    .onDelete("cascade"),
  index("pos_card_stock_holds_stock_idx").on(t.stockId, t.expiresAt),
  index("pos_card_stock_holds_expiry_idx").on(t.expiresAt),
]);
