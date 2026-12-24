import { sql } from "drizzle-orm";
import {
  check,
  boolean,
  foreignKey,
  index,
  pgTable,
  serial,
  integer,
  jsonb,
  numeric,
  varchar,
  timestamp,
  pgEnum,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { purchases } from "./purchases.js";
import { businesses } from "./businesses.js";
import { paymentAccounts } from "./paymentAccounts.js";

// 1. Enum for Payment Method
export const paymentMethodEnum = pgEnum("payment_method", [
  "cash",
  "bank_transfer",
  "cheque",
  "card",
  "other",
]);

// 2. The Payments Table
export const purchasePayments = pgTable(
  "purchase_payments",
  {
    id: serial("id").primaryKey(),

    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),

    // Link back to the main purchase order
    purchaseId: integer("purchase_id").notNull(),

    // How much was paid in THIS specific transaction
    amount: numeric("amount", { precision: 12, scale: 2, mode: "number" }).notNull(),

    // The method used for THIS transaction
    method: paymentMethodEnum("method").notNull(),

    // Optional notes for this specific payment (e.g., "Cheque #12345")
    notes: text("notes"),
    externalReference: varchar("external_reference", { length: 120 }),
    isAdvanceAllocation: boolean("is_advance_allocation").notNull().default(false),
    idempotencyKey: varchar("idempotency_key", { length: 120 }),
    requestHash: varchar("request_hash", { length: 64 }),
    responseSnapshot: jsonb("response_snapshot").$type<{
      purchaseOrderNumber: string;
      outstandingAfter: number;
      paymentStatus: "paid" | "partial" | "unpaid";
    }>(),

    paymentDate: timestamp("payment_date").defaultNow().notNull(),
    /**
     * Finance & Growth: cash/bank account this payment moved
     * (payment_accounts). Nullable — legacy rows predate Finance.
     */
    paymentAccountId: integer("payment_account_id"),
  },
  (table) => [
    index("purchase_payments_business_id_idx").on(table.businessId),
    unique("purchase_payments_id_business_uq").on(table.id, table.businessId),
    uniqueIndex("purchase_payments_external_reference_uq").on(table.businessId, table.method, sql`lower(btrim(${table.externalReference}))`)
      .where(sql`${table.externalReference} is not null`),
    unique("purchase_payments_business_request_uq").on(table.businessId, table.idempotencyKey),
    check("purchase_payments_request_complete", sql`num_nonnulls(${table.idempotencyKey}, ${table.requestHash}, ${table.responseSnapshot}) in (0, 3)`),
    foreignKey({
      columns: [table.purchaseId, table.businessId],
      foreignColumns: [purchases.id, purchases.businessId],
      name: "purchase_payments_purchase_business_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.paymentAccountId, table.businessId],
      foreignColumns: [paymentAccounts.id, paymentAccounts.businessId],
      name: "purchase_payments_payment_account_business_fkey",
    }),
  ],
);
