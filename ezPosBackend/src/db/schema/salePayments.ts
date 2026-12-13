import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  timestamp,
  unique,
  varchar,
  text,
} from "drizzle-orm/pg-core";
import { sales } from "./sales.js";
import { customers } from "./customers.js";
import { businesses } from "./businesses.js";
import { paymentAccounts } from "./paymentAccounts.js";
import { sslcommerzSettlementLines } from "./sslcommerzPayouts.js";

export const MANUAL_COD_COLLECTION_NOTE = "COD collection on delivery";
export const DELIVERY_FEE_REFUND_METHOD = "delivery_fee_refund";

export const salePayments = pgTable(
  "sale_payments",
  {
    id: serial().primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    saleId: integer("sale_id").notNull(),
    customerId: integer("customer_id").references(() => customers.id),
    amount: numeric("amount", { precision: 10, scale: 2, mode: "number" }).notNull(),
    paymentMethod: varchar("payment_method", { length: 50 }).notNull(), // cash | bangla_qr | card
    reference: varchar("reference", { length: 100 }),                   // digital transaction id
    tendered: numeric("tendered", { precision: 10, scale: 2, mode: "number" }), // cash only
    /** Gateway/processor fee for this capture (online profitability input). */
    gatewayFee: numeric("gateway_fee", { precision: 12, scale: 2, mode: "number" }).default(0),
    paymentDate: timestamp("payment_date", { mode: "string" }).default(sql`(now() AT TIME ZONE 'UTC')`).notNull(),
    notes: text(),
    idempotencyKey: varchar("idempotency_key", { length: 120 }),
    requestHash: varchar("request_hash", { length: 64 }),
    responseSnapshot: jsonb("response_snapshot").$type<{
      invoiceNumber: string;
      outstandingAfter: number;
      paymentStatus: "paid" | "partial" | "unpaid";
    }>(),
    /**
     * Finance & Growth: the cash/bank/MFS account this capture moved
     * (payment_accounts). Nullable — rows from before Finance activation
     * have none. Composite FK keeps the account in the same business.
     */
    paymentAccountId: integer("payment_account_id"),
    steadfastReconciledLineId: integer("steadfast_reconciled_line_id"),
  },
  (t) => [
    foreignKey({
      columns: [t.steadfastReconciledLineId, t.businessId],
      foreignColumns: [sslcommerzSettlementLines.id, sslcommerzSettlementLines.businessId],
      name: "sale_payments_steadfast_reconciled_line_fk",
    }),
    index("sale_payments_business_id_idx").on(t.businessId),
    index("sale_payments_receipt_idx").on(t.businessId, t.saleId, t.id),
    unique("sale_payments_id_business_uq").on(t.id, t.businessId),
    unique("sale_payments_business_request_uq").on(t.businessId, t.idempotencyKey),
    check("sale_payments_request_complete", sql`num_nonnulls(${t.idempotencyKey}, ${t.requestHash}, ${t.responseSnapshot}) in (0, 3)`),
    check("sale_payments_amount_direction", sql`
      (${t.paymentMethod} = 'delivery_fee_refund' AND ${t.amount} < 0)
      OR (${t.paymentMethod} <> 'delivery_fee_refund' AND ${t.amount} > 0)
    `),
    // Aligned with migrations 0035 + 0090 (live DB): ledger-internal methods
    // plus sslcommerz for storefront/online order gateway capture (stage 5)
    // and woocommerce for captures ingested from Woo order webhooks
    // (confirmWooPaidOrder — money already taken in Woo before sync).
    check(
      "sale_payments_method_valid",
      sql`${t.paymentMethod} in ('cash','bangla_qr','card','store_credit','loyalty_points','gift_card','sslcommerz','woocommerce','steadfast','delivery_fee_refund')`,
    ),
    foreignKey({
      columns: [t.saleId, t.businessId],
      foreignColumns: [sales.id, sales.businessId],
      name: "sale_payments_sale_business_fkey",
    }),
    // References are scoped per business: two tenants recording the same
    // gateway reference (their own bKash/Nagad merchant accounts) is
    // legitimate and must not collide. Duplicates WITHIN a business for the
    // same method are still rejected — the cashier double-entry protection
    // is unchanged. Both workstreams resolved the pending policy decision
    // identically; the constraint name follows 0016 in this lineage.
    // 'sslcommerz' covers storefront order capture (website platform).
    unique("sale_payments_business_method_reference_unique").on(
      t.businessId,
      t.paymentMethod,
      t.reference,
    ),
    foreignKey({
      columns: [t.paymentAccountId, t.businessId],
      foreignColumns: [paymentAccounts.id, paymentAccounts.businessId],
      name: "sale_payments_payment_account_business_fkey",
    }),
  ],
);
