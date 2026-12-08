import { integer, jsonb, numeric, pgTable, text, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import type { CreateSalePayload } from "../../modules/sales/schemas/sales.schema.js";
import { businesses } from "./businesses.js";

export const posCardCheckouts = pgTable("pos_card_checkouts", {
  businessId: integer("business_id").notNull().references(() => businesses.id),
  checkoutId: uuid("checkout_id").notNull(),
  transactionId: varchar("transaction_id", { length: 30 }).notNull().unique(),
  locationId: integer("location_id").notNull(),
  cashierId: integer("cashier_id").notNull(),
  terminalId: integer("terminal_id"),
  origin: text().notNull(),
  payload: jsonb().$type<CreateSalePayload>().notNull(),
  allowBelowMinimum: integer("allow_below_minimum").notNull().default(0),
  amount: numeric({ precision: 10, scale: 2, mode: "number" }).notNull(),
  status: varchar({ length: 20 }).$type<"pending" | "failed" | "cancelled" | "review" | "completed">().notNull().default("pending"),
  gatewayUrl: text("gateway_url"),
  providerReference: varchar("provider_reference", { length: 100 }),
  saleId: integer("sale_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique("pos_card_checkouts_business_checkout_key").on(t.businessId, t.checkoutId)]);
