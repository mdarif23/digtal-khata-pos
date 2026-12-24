import assert from "node:assert/strict";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { allocatedRefundLinesSql, netRefundSql } from "../modules/sales/sales.reportingAmounts.js";

test("reporting SQL removes VAT once and reconciles refund allocations to the header cent", {
  skip: process.env.INTEGRATION_TESTS !== "1" || !process.env.DATABASE_URL,
}, async () => {
  const { db, pool } = await import("../db/schema/index.js");
  try {
    await db.transaction(async (tx) => {
      const identity = await tx.execute<{ database: string }>(sql`select current_database() as database`);
      assert.equal(identity.rows[0]?.database, "ezpos_test");
      const result = await tx.execute<{ refund_id: number; line_id: number; net_refund: string }>(sql`
        with fixtures(refund_id, line_id, weight, header, vat, total) as (
          values (1, 1, 1::numeric, 1::numeric, 30::numeric, 300::numeric),
                 (1, 2, 1, 1, 30, 300),
                 (1, 3, 1, 1, 30, 300),
                 (2, 4, 120, 120, 20, 240),
                 (3, 5, 1, 1, 0, 0),
                 (4, 6, 1, 1, 0, 1),
                 (4, 7, 1, 1, 0, 1),
                 (4, 8, 1, 1, 0, 1)
        ), refund_lines as (
          select *, ${netRefundSql(sql`header`, sql`vat`, sql`total`)} as refunded
          from fixtures
        )
        select refund_id, line_id, net_refund
        from (${allocatedRefundLinesSql}) refunds order by refund_id, line_id
      `);
      assert.deepEqual(result.rows.map(({ net_refund }) => net_refund), [
        "0.30", "0.30", "0.30", "110.00", "1.00", "0.33", "0.34", "0.33",
      ]);
    }, { accessMode: "read only" });
  } finally {
    await pool.end();
  }
});
