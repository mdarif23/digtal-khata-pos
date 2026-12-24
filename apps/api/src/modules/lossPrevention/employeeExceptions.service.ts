import { and, asc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { auditLog } from "../../db/schema/auditLog.js";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import { sales } from "../../db/schema/sales.js";
import { users } from "../../db/schema/users.js";
import { assertLocationInScope } from "../../middleware/location.js";
import type { DbLike } from "../../services/audit.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { BadRequestError } from "../../utils/handleError.js";
import { businessLocalDate } from "../../utils/money.js";

const id = z.coerce.number().int().positive().max(2_147_483_647);
const minimumSample = 20;
const pageSize = 25;

export const employeeExceptionQuery = z.strictObject({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  locationId: id.optional(),
  employeeId: id.optional(),
  role: z.string().trim().min(1).max(60).optional(),
  page: z.coerce.number().int().min(1).max(1_000).default(1),
});

type Query = z.output<typeof employeeExceptionQuery>;

export async function listEmployeeExceptions(businessId: number, locationIds: number[] | null, input: Query, executor: DbLike = db) {
  if (input.locationId !== undefined) assertLocationInScope(input.locationId, locationIds);
  const timezone = await getBusinessTimezone(executor, businessId);
  const to = input.to ?? businessLocalDate(new Date(), timezone);
  const toDate = new Date(`${to}T00:00:00Z`);
  const from = input.from ?? new Date(toDate.getTime() - 29 * 86_400_000).toISOString().slice(0, 10);
  const span = (toDate.getTime() - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (span < 0 || span >= 90) throw new BadRequestError("Choose a date range of 1 to 90 days.");

  // Select one checkout audit record per finalized sale. A sale refunded or
  // voided later was still a completed checkout during this observation window.
  const checkout = executor.selectDistinctOn([sales.id], {
    saleId: sales.id, employeeId: auditLog.actorUserId, locationId: sales.locationId,
    role: auditLog.actorRole, channel: sales.channel, metadata: auditLog.metadata,
  }).from(auditLog).innerJoin(sales, and(eq(auditLog.businessId, sales.businessId), eq(auditLog.entityId, sales.id),
    eq(auditLog.actorUserId, sales.cashierUserId), eq(auditLog.locationId, sales.locationId)))
    .where(and(
      eq(auditLog.businessId, businessId), eq(auditLog.action, "sale.create"), eq(auditLog.entityType, "sale"),
      inArray(sales.channel, ["pos", "offline"]), isNotNull(auditLog.actorUserId), isNotNull(sales.locationId),
      gte(auditLog.createdAt, sql`(${from}::date::timestamp at time zone ${timezone})`),
      lt(auditLog.createdAt, sql`((${to}::date + 1)::timestamp at time zone ${timezone})`),
      locationIds === null ? undefined : inArray(sales.locationId, locationIds),
      input.locationId === undefined ? undefined : eq(sales.locationId, input.locationId),
    )).orderBy(sales.id, auditLog.id).as("checkout");

  const isRecorded = (field: string) => sql`jsonb_typeof(${checkout.metadata}->${field}::text) = 'number'`;
  const positive = (field: string) => sql`case when ${isRecorded(field)} then (${checkout.metadata}->>${field}::text)::numeric > 0 else false end`;
  const discountRecorded = sql`${isRecorded("manualItemDiscount")} and ${isRecorded("manualCartDiscount")}`;
  const overrideRecorded = isRecorded("manualPriceOverrides");
  const rows = await executor.select({
    employeeId: checkout.employeeId, employee: users.fullName, locationId: checkout.locationId, location: locations.name,
    role: checkout.role, channel: checkout.channel, completedSales: sql<number>`count(*)::integer`,
    discountSample: sql<number>`count(*) filter (where ${discountRecorded})::integer`,
    manualDiscounts: sql<number>`count(*) filter (where ${discountRecorded} and (${positive("manualItemDiscount")} or ${positive("manualCartDiscount")}))::integer`,
    overrideSample: sql<number>`count(*) filter (where ${overrideRecorded})::integer`,
    priceOverrides: sql<number>`count(*) filter (where ${positive("manualPriceOverrides")})::integer`,
    approvedBelowMinimum: sql<number>`count(*) filter (where ${positive("belowMinimumApprovedBy")})::integer`,
  }).from(checkout).innerJoin(users, eq(users.id, checkout.employeeId))
    .innerJoin(locations, and(eq(locations.id, checkout.locationId), eq(locations.businessId, businessId)))
    .where(and(
      input.employeeId === undefined ? undefined : eq(checkout.employeeId, input.employeeId),
      input.role === undefined ? undefined : eq(checkout.role, input.role),
    ))
    .groupBy(checkout.employeeId, users.fullName, checkout.locationId, locations.name, checkout.role, checkout.channel)
    .orderBy(asc(users.fullName), asc(checkout.employeeId), asc(checkout.locationId), asc(checkout.role), asc(checkout.channel))
    .limit(pageSize + 1).offset((input.page - 1) * pageSize);

  return {
    from, to, minimumSample, hasNext: rows.length > pageSize,
    rows: rows.slice(0, pageSize).map((row) => ({
      employeeId: row.employeeId, employee: row.employee, locationId: row.locationId, location: row.location,
      role: row.role, channel: row.channel, completedSales: row.completedSales,
      manualDiscounts: checkoutRate(row.manualDiscounts, row.discountSample, row.role),
      priceOverrides: checkoutRate(row.priceOverrides, row.overrideSample, row.role),
      approvedBelowMinimum: row.approvedBelowMinimum,
    })),
  };
}

function checkoutRate(count: number, sample: number, role: string | null) {
  return { count, sample, percentage: role !== null && sample >= minimumSample ? (count / sample) * 100 : null };
}
