import { date, doublePrecision, integer, numeric, pgTable, serial, timestamp, varchar } from "drizzle-orm/pg-core";

export const batchMarkdowns = pgTable("inventory_batch_markdowns", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  batchId: integer("batch_id").notNull(),
  listPrice: numeric("list_price", { precision: 18, scale: 6 }).notNull(),
  offerPrice: numeric("offer_price", { precision: 16, scale: 2 }).notNull(),
  startsOn: date("starts_on").notNull(),
  endsOn: date("ends_on").notNull(),
  reason: varchar("reason", { length: 500 }).notNull(),
  proposedBy: integer("proposed_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  state: varchar("state", { length: 12 }).notNull().default("pending"),
  reviewedBy: integer("reviewed_by"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  cancelledBy: integer("cancelled_by"),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
});

export const batchMarkdownAllocations = pgTable("batch_markdown_allocations", {
  id: serial("id").primaryKey(),
  businessId: integer("business_id").notNull(),
  markdownId: integer("markdown_id").notNull(),
  saleItemId: integer("sale_item_id").notNull().unique(),
  quantity: doublePrecision("quantity").notNull(),
  netRevenue: numeric("net_revenue", { precision: 18, scale: 2 }).notNull(),
  unitCost: numeric("unit_cost", { precision: 18, scale: 6 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
