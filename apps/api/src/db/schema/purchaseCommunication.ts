import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { purchases } from "./purchases.js";

/**
 * Purchase Order Communication (migration 0101) — one row per communication
 * action on a purchase order: the channel used, the EVIDENCE-BASED state of
 * the message/document, and a snapshot of what was actually sent.
 *
 * Communication status is deliberately a SEPARATE concept from the purchase
 * lifecycle status (owner decision): sending never mutates
 * `purchases.status`, and only a provider-verified webhook may ever claim
 * `delivered`/`read` (not part of the CHECK yet — Click-to-Chat and email
 * sends cannot honestly assert either).
 *
 * Cross-domain id columns (supplier_id, created_by_user_id) are plain
 * integers validated in the service (product_demands precedent); the
 * (purchase_id, business_id) composite FK mirrors purchase_items so a
 * communication row can only point at a purchase inside its own business.
 */
export const purchaseCommunications = pgTable(
  "purchase_communications",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id").notNull(),
    purchaseId: integer("purchase_id").notNull(),
    supplierId: integer("supplier_id"),
    channel: varchar("channel", { length: 20 }).notNull(),
    status: varchar("status", { length: 20 }).notNull(),
    /** Normalized phone (whatsapp) or email address, when applicable. */
    recipient: varchar("recipient", { length: 255 }),
    /** Email subject snapshot. */
    subject: varchar("subject", { length: 255 }),
    /** The message as the user actually sent/prepared it. */
    messageSnapshot: text("message_snapshot"),
    /** Email provider message id when the provider returned one. */
    providerMessageId: varchar("provider_message_id", { length: 255 }),
    errorMessage: text("error_message"),
    /** Revision of the purchase this communication was made against. */
    purchaseRevision: integer("purchase_revision").default(1).notNull(),
    createdByUserId: integer("created_by_user_id").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    /** When the provider accepted the message (email `sent` state). */
    sentAt: timestamp("sent_at"),
  },
  (table) => [
    check(
      "purchase_communications_channel_check",
      sql`${table.channel} IN ('whatsapp', 'email', 'pdf_download', 'print')`,
    ),
    check(
      "purchase_communications_status_check",
      sql`${table.status} IN ('prepared', 'opened', 'sent', 'failed', 'confirmed', 'completed')`,
    ),
    index("purchase_communications_purchase_created_idx").on(
      table.purchaseId,
      table.createdAt,
    ),
    foreignKey({
      columns: [table.purchaseId, table.businessId],
      foreignColumns: [purchases.id, purchases.businessId],
      name: "purchase_communications_purchase_business_fkey",
    }),
  ],
);

/**
 * Append-only supplier-response history (migration 0101). The CURRENT
 * response status lives on `purchases.supplier_response_status` for list
 * filtering and is written in the SAME transaction as the history row;
 * 'awaiting_response' is the default absence of a response and is never a
 * history row.
 */
export const purchaseSupplierResponses = pgTable(
  "purchase_supplier_responses",
  {
    id: serial("id").primaryKey().notNull(),
    businessId: integer("business_id").notNull(),
    purchaseId: integer("purchase_id").notNull(),
    responseStatus: varchar("response_status", { length: 30 }).notNull(),
    notes: text(),
    /** The user-entered date/time the supplier actually responded. */
    respondedAt: timestamp("responded_at"),
    createdByUserId: integer("created_by_user_id").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    check(
      "purchase_supplier_responses_status_check",
      sql`${table.responseStatus} IN ('accepted', 'rejected', 'changes_requested', 'partially_accepted')`,
    ),
    index("purchase_supplier_responses_purchase_created_idx").on(
      table.purchaseId,
      table.createdAt,
    ),
    foreignKey({
      columns: [table.purchaseId, table.businessId],
      foreignColumns: [purchases.id, purchases.businessId],
      name: "purchase_supplier_responses_purchase_business_fkey",
    }),
  ],
);
