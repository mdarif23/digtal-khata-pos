import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { sales } from "../../db/schema/sales.js";
import { BadRequestError } from "../../utils/handleError.js";

export const storeFilter = z.union([z.literal("unattributed"), z.coerce.number().int().positive()]).optional();
export type StoreFilter = z.infer<typeof storeFilter>;

export function parseStoreFilter(value: unknown): StoreFilter {
  const parsed = storeFilter.safeParse(value);
  if (!parsed.success) throw new BadRequestError("Invalid storefront filter.");
  return parsed.data;
}

// Always composed with the caller's business and location restrictions.
export function storeScope(id: StoreFilter): SQL | undefined {
  if (id === undefined) return undefined;
  return and(eq(sales.channel, "custom_storefront"), id === "unattributed"
    ? isNull(sales.originStorefrontId) : eq(sales.originStorefrontId, id));
}

export function orderWindow(column: SQL, timezone: string, from?: string, to?: string) {
  return and(
    from ? sql`${column} >= (${from}::date::timestamp AT TIME ZONE ${timezone})` : undefined,
    to ? sql`${column} < ((${to}::date + 1)::timestamp AT TIME ZONE ${timezone})` : undefined,
  );
}

export const workQueue = z.enum(["open","confirmation","dispatch","pickup","failed","returns","cod"]);
export type WorkQueue = z.infer<typeof workQueue>;
export const queueWhere: Record<WorkQueue, SQL> = {
  open: sql`(${sales.status}='pending' or (${sales.status}='completed' and ${sales.fulfillmentStatus} not in ('delivered','picked_up','returned','partially_returned')))`,
  confirmation: sql`${sales.status}='pending' and ${sales.codConfirmBy} is not null`,
  dispatch: sql`${sales.status}='completed' and ${sales.pickupStorefrontId} is null and ${sales.fulfillmentStatus} in ('confirmed','processing','packed','ready_to_ship','unfulfilled')`,
  pickup: sql`${sales.status}='pending' and ${sales.pickupStorefrontId} is not null`,
  failed: sql`${sales.status}='pending' and exists (select 1 from online_order_payments op where op.sale_id=${sales.id} and op.status='failed')`,
  returns: sql`${sales.fulfillmentStatus} in ('return_requested','partially_returned','returned')`,
  cod: sql`${sales.status}='completed' and ${sales.gatewayExpiresAt} is null and ${sales.pickupStorefrontId} is null and ${sales.dueAmount}>0`,
};
