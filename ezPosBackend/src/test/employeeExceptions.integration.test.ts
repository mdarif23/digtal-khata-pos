import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { businesses } from "../db/schema/businesses.js";
import { locations } from "../db/schema/locations.js";
import { sales } from "../db/schema/sales.js";
import { users } from "../db/schema/users.js";
import { connectTestDb } from "./helpers/db.js";

test("employee checkout exceptions respect tenant, location, historical role and sample coverage", {
  skip: process.env.INTEGRATION_TESTS !== "1",
}, async () => {
  const connection = await connectTestDb();
  await connection.end();
  const { db, pool } = await import("../db/schema/index.js");
  const { listEmployeeExceptions } = await import("../modules/lossPrevention/employeeExceptions.service.js");
  const rollback = new Error("Roll back employee exception fixtures");
  try {
    await assert.rejects(db.transaction(async (tx) => {
      const actual = await tx.execute<{ name: string }>(sql`select current_database() as name`);
      assert.equal(actual.rows[0]?.name, "ezpos_test");
      const run = randomUUID();
      const [user] = await tx.insert(users).values({ email: `${run}@example.test`, passwordHash: "test-only", fullName: "Test Cashier" }).returning();
      assert.ok(user);
      const [business, otherBusiness] = await tx.insert(businesses).values([
        { name: "Report fixture", slug: run, createdByUserId: user.id },
        { name: "Other report fixture", slug: `${run}-other`, createdByUserId: user.id },
      ]).returning();
      assert.ok(business && otherBusiness);
      const [store, otherStore, otherTenant] = await tx.insert(locations).values([
        { name: "Test counter", businessId: business.id },
        { name: "Other counter", businessId: business.id },
        { name: "Other tenant counter", businessId: otherBusiness.id },
      ]).returning();
      assert.ok(store && otherStore && otherTenant);
      const fixtures = [
        ...Array.from({ length: 20 }, () => ({ location: store, role: "Cashier" })),
        { location: store, role: "Manager" }, { location: store, role: null },
        { location: otherStore, role: "Cashier" }, { location: otherTenant, role: "Cashier" },
      ];
      const checkouts = await tx.insert(sales).values(fixtures.map(({ location }, index) => ({
        businessId: location.businessId, locationId: location.id, cashierUserId: user.id,
        finalTotal: 100, invoiceNumber: `${run}-${index}`,
      }))).returning();
      const events = checkouts.map((checkout, index) => ({
        businessId: checkout.businessId, locationId: checkout.locationId, actorUserId: user.id,
        actorRole: fixtures[index]!.role, entityType: "sale", entityId: checkout.id, action: "sale.create",
        createdAt: new Date("2026-11-09T18:00:00Z"),
        metadata: {
          manualItemDiscount: index === 0 ? 5 : 0, manualCartDiscount: 0,
          ...(index === 19 ? {} : { manualPriceOverrides: index === 0 ? 1 : 0 }),
          ...(index === 0 ? { belowMinimumApprovedBy: user.id } : {}),
        },
      }));
      // Exercise the report against both historical and current audit schemas.
      await tx.execute(sql`
        insert into audit_log (business_id, location_id, actor_user_id, actor_role, entity_type, entity_id, action, created_at, metadata)
        values ${sql.join([...events, events[0]!].map((event) => sql`(${event.businessId}, ${event.locationId}, ${event.actorUserId},
          ${event.actorRole}, ${event.entityType}, ${event.entityId}, ${event.action},
          ${event.createdAt.toISOString()}::timestamptz, ${JSON.stringify(event.metadata)}::jsonb)`), sql`, `)}
      `);

      const input = { from: "2026-11-10", to: "2026-11-10", page: 1 };
      const { rows } = await listEmployeeExceptions(business.id, [store.id], input, tx);
      assert.equal(rows.length, 3);
      assert.ok(rows.every((row) => row.locationId === store.id));
      const cashier = rows.find((row) => row.role === "Cashier");
      assert.equal(cashier?.completedSales, 20);
      assert.deepEqual(cashier?.manualDiscounts, { count: 1, sample: 20, percentage: 5 });
      assert.deepEqual(cashier?.priceOverrides, { count: 1, sample: 19, percentage: null });
      assert.equal(cashier?.approvedBelowMinimum, 1);
      assert.equal(rows.find((row) => row.role === "Manager")?.manualDiscounts.percentage, null);
      assert.equal(rows.find((row) => row.role === null)?.completedSales, 1);
      const all = await listEmployeeExceptions(business.id, null, input, tx);
      assert.equal(all.rows.length, 4);
      assert.ok(all.rows.every((row) => row.locationId !== otherTenant.id));
      assert.deepEqual((await listEmployeeExceptions(business.id, [], input, tx)).rows, []);
      await assert.rejects(listEmployeeExceptions(business.id, [store.id], { ...input, locationId: otherStore.id }, tx), {
        name: "ForbiddenError",
      });
      throw rollback;
    }), (error: unknown) => error === rollback);
  } finally {
    await pool.end();
  }
});
