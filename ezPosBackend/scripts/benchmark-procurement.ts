import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/unspecified");
assert(["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) && url.pathname === "/ezpos_test",
  "Set DATABASE_URL to a disposable loopback database named ezpos_test.");

const [businessId, locationId, supplierId, variantId] = process.argv.slice(2).map(Number);
assert([businessId, locationId, supplierId, variantId].every((id) => Number.isSafeInteger(id) && id! > 0),
  "Pass fixture IDs for business, location, supplier and variant.");
const scope = { businessId: businessId!, locationId: locationId! };
const { db, pool } = await import("../src/db/schema/index.js");
const { createPurchaseInTx } = await import("../src/modules/purchases/purchases.service.js");
const { assertProcurementPurchaseTotals } = await import("../src/modules/purchases/purchasePrecision.js");
const { supplierIntelligenceDashboard } = await import("../src/modules/procurement/procurementIntelligence.dashboard.js");
const rollback = new Error("Rollback disposable benchmark draft");

async function createDraft(reconcile: boolean) {
  try {
    await db.transaction(async (tx) => {
      const purchase = await createPurchaseInTx(tx, scope.businessId, {
        supplierId: supplierId!, purchaseDate: new Date(), notes: null, discount: 0, discountBasis: "fixed", tax: 0, shippingCost: 0,
        items: [{ variantId: variantId!, quantity: 2, purchasePrice: 100, discount: 0, tax: 0 }],
      }, { locationId: scope.locationId, expectedDeliveryDate: null });
      if (reconcile) {
        await assertProcurementPurchaseTotals(tx, scope, purchase.id, 200, new Map([[variantId!, 200_000_000n]]));
      }
      throw rollback;
    }, { isolationLevel: "serializable" });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

function summary(times: number[]) {
  const sorted = times.toSorted((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!.toFixed(2);
  return { samples: times.length, p50ms: percentile(0.5), p95ms: percentile(0.95) };
}

async function record(times: number[], operation: () => Promise<unknown>) {
  const start = performance.now();
  await operation();
  times.push(performance.now() - start);
}

try {
  const connection = await pool.query("SELECT current_database() AS name");
  assert.equal(connection.rows[0]?.name, "ezpos_test");
  const dashboard = () => supplierIntelligenceDashboard(scope, {}, { ledger: true, issues: true });
  const before: number[] = [];
  const after: number[] = [];
  const reports: number[] = [];
  for (let index = 0; index < 5; index += 1) {
    await createDraft(false);
    await createDraft(true);
    await dashboard();
  }
  for (let index = 0; index < 40; index += 1) {
    if (index % 2 === 0) {
      await record(before, () => createDraft(false));
      await record(after, () => createDraft(true));
    } else {
      await record(after, () => createDraft(true));
      await record(before, () => createDraft(false));
    }
    await record(reports, dashboard);
  }
  console.table({ purchaseBeforeReconciliation: summary(before), purchaseWithReconciliation: summary(after),
    supplierDashboard: summary(reports) });
} finally {
  await pool.end();
}
