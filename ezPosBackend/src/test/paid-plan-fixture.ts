import assert from "node:assert/strict";
import type { Client } from "pg";
import type { PlanFeatures } from "../db/schema/subscriptionPlans.js";

// Migrations do not create the trial catalog row. Integration suites must
// work before any web or tenancy test has populated the disposable database.
export async function ensureTestTrial(pg: Client) {
  assert.equal(process.env.INTEGRATION_TESTS, "1");
  const db = await pg.query("SELECT current_database() AS db");
  assert.equal(db.rows[0]?.db, "ezpos_test");
  await pg.query(`INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active)
    VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true)
    ON CONFLICT (slug) DO NOTHING`);
}

/** Install a billable catalog choice on the test owner's existing trial.
 * This does not activate the subscription or issue an invoice. */
export async function selectTestBillingPlan(pg: Client, businessId: number, features?: PlanFeatures) {
  assert.equal(process.env.INTEGRATION_TESTS, "1");
  const db = await pg.query("SELECT current_database() AS db");
  assert.equal(db.rows[0]?.db, "ezpos_test");
  const result = await pg.query(
    `WITH plan AS (
      INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active, features)
      VALUES ('Test billing plan', $1, 'monthly', 500, 'BDT', true, $3::jsonb) RETURNING id
    )
    UPDATE subscriptions SET plan_id = plan.id FROM plan
    WHERE business_id = $2 AND status = 'trialing'
    RETURNING current_period_end`,
    ["test-billing-" + businessId + "-" + Date.now(), businessId, features ?? null],
  );
  assert.equal(result.rowCount, 1);
  return result.rows[0].current_period_end as Date;
}
