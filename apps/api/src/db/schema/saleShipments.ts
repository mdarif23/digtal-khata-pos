import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { sales } from "./sales.js";
import { businesses } from "./businesses.js";

/**
 * Courier shipment for an online order. One active shipment per order —
 * failed delivery / redelivery updates this row; the full history lives in
 * sale_order_events. Manual courier tracking works without any courier API.
 */
export const saleShipments = pgTable(
  "sale_shipments",
  {
    id: serial().primaryKey().notNull(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    saleId: integer("sale_id").notNull(),
    courierName: varchar("courier_name", { length: 120 }),
    courierService: varchar("courier_service", { length: 120 }),
    trackingNumber: varchar("tracking_number", { length: 120 }),
    shipmentDate: timestamp("shipment_date", { withTimezone: true }),
    expectedDeliveryDate: timestamp("expected_delivery_date", {
      withTimezone: true,
    }),
    /** What the courier charges the business (profitability expense side). */
    shippingCost: numeric("shipping_cost", {
      precision: 10,
      scale: 2,
      mode: "number",
    }).default(0),
    returnShippingCost: numeric("return_shipping_cost", { precision: 10, scale: 2, mode: "number" }).default(0).notNull(),
    /** preparing | in_transit | delivered | failed */
    status: varchar("status", { length: 20 }).default("preparing").notNull(),
    notes: text(),
    referenceUrl: varchar("reference_url", { length: 300 }),
    courierProvider: varchar("courier_provider", { length: 24 }).$type<"steadfast">(),
    courierBookingState: varchar("courier_booking_state", { length: 16 }).$type<"booking" | "review" | "booked" | "rejected">(),
    courierInvoice: varchar("courier_invoice", { length: 64 }),
    courierConsignmentId: varchar("courier_consignment_id", { length: 40 }),
    courierStatus: varchar("courier_status", { length: 64 }),
    courierStatusEventAt: timestamp("courier_status_event_at", { withTimezone: true }),
    courierReturnStatus: varchar("courier_return_status", { length: 64 }),
    courierReturnEventAt: timestamp("courier_return_event_at", { withTimezone: true }),
    courierTrackingMessage: varchar("courier_tracking_message", { length: 500 }),
    courierTrackingEventAt: timestamp("courier_tracking_event_at", { withTimezone: true }),
    courierCheckedAt: timestamp("courier_checked_at", { withTimezone: true }),
    courierBookingAt: timestamp("courier_booking_at", { withTimezone: true }),
    courierCodAmount: numeric("courier_cod_amount", { precision: 10, scale: 2, mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.saleId, table.businessId],
      foreignColumns: [sales.id, sales.businessId],
      name: "sale_shipments_sale_business_fkey",
    }),
    unique("sale_shipments_sale_unique").on(table.saleId, table.businessId),
    uniqueIndex("sale_shipments_courier_invoice_uq").on(table.courierProvider, table.courierInvoice).where(sql`${table.courierInvoice} IS NOT NULL`),
    check("sale_shipments_courier_booking_check", sql`(${table.courierProvider} IS NULL AND ${table.courierBookingState} IS NULL AND ${table.courierInvoice} IS NULL)
      OR (${table.courierProvider} IS NOT NULL AND ${table.courierProvider} = 'steadfast' AND ${table.courierInvoice} IS NOT NULL
      AND ${table.courierBookingState} IS NOT NULL AND ${table.courierBookingState} IN ('booking', 'review', 'booked', 'rejected'))`),
    index("sale_shipments_business_date_idx").on(
      table.businessId,
      table.shipmentDate,
    ),
  ],
);
