import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { runSupplierQuotationExpiryAlerts } from "../modules/procurement/procurementIntelligence.opportunities.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { authHeaders, createOwnerCtx, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);
const root = "/api/procurement/intelligence";
const rfq = "/api/procurement/quotation-requests";

describe("Procurement intelligence and savings", { skip: !enabled }, () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, options: "-c timezone=UTC" });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let other: OwnerCtx;
  let branchReader: OwnerCtx;
  let branch: number;
  let otherBranch: number;
  let supplierA: number;
  let supplierB: number;
  let variant: number;
  let second: number;
  let product: number;
  let today: string;
  let source: { id: number; itemId: number };
  let target: { id: number; itemId: number };

  async function insertId(statement: string, values: unknown[]) {
    return (await client.query<{ id: number }>(statement, values)).rows[0]!.id;
  }

  async function api(path: string, method = "GET", payload?: unknown, actor = owner, location?: number) {
    const response = await fetch(server.baseUrl + path, {
      method, headers: authHeaders(actor, location === undefined ? {} : { "X-Location-Id": String(location) }),
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    return { status: response.status, data: response.headers.get("content-type")?.includes("json")
      ? await response.json() : await response.text() };
  }

  async function seedVariant(name: string) {
    const product = await insertId("INSERT INTO products(business_id,name,status) VALUES($1,$2,'active') RETURNING id",
      [owner.businessId, name]);
    const variant = await insertId("INSERT INTO product_variants(business_id,product_id,sku,selling_price,status) VALUES($1,$2,$3,300,'active') RETURNING id",
      [owner.businessId, product, name]);
    return { product, variant };
  }

  async function order(number: string, supplier: number, price: number, freight: number, daysAgo: number) {
    const total = 100 * price + freight;
    const id = await insertId(`INSERT INTO purchases (business_id,location_id,supplier_id,currency,purchase_order_number,
      purchase_date,created_at,subtotal,shipping_cost,total_amount,due_amount)
      VALUES ($1,$2,$3,'BDT',$4,now()-$5*interval '1 day',now()-$5*interval '1 day',$6,$7,$8,$8) RETURNING id`,
    [owner.businessId, branch, supplier, number, daysAgo, price * 100, freight, total]);
    const itemId = await insertId(`INSERT INTO purchase_items (business_id,purchase_id,variant_id,quantity,received_quantity,unit_cost)
      VALUES ($1,$2,$3,100,0,$4) RETURNING id`, [owner.businessId, id, variant, price]);
    return { id, itemId };
  }

  async function receive(order: { id: number; itemId: number }, price: number, daysAgo: number) {
    const receiptId = await insertId(`INSERT INTO purchase_receiving_records (business_id,purchase_id,purchase_item_id,variant_id,
      location_id,delivered_quantity,accepted_quantity,unit_cost,currency,received_by_user_id,created_at)
      VALUES ($1,$2,$3,$4,$5,100,100,$6,'BDT',$7,now()-$8*interval '1 day') RETURNING id`,
    [owner.businessId, order.id, order.itemId, variant, branch, price, owner.userId, daysAgo]);
    const batch = await insertId(`INSERT INTO inventory_batches (business_id,location_id,variant_id,purchase_item_id,receiving_record_id,
      batch_number,quantity_received,quantity_remaining,purchase_price) VALUES ($1,$2,$3,$4,$5,$6,100,100,$7) RETURNING id`,
    [owner.businessId, branch, variant, order.itemId, receiptId, `batch-${receiptId}`, price]);
    await client.query("UPDATE purchase_items SET received_quantity=100,delivered_quantity=100 WHERE id=$1", [order.itemId]);
    await client.query("UPDATE purchases SET status='received' WHERE id=$1", [order.id]);
    return batch;
  }

  before(async () => {
    await client.connect();
    assert.equal((await client.query("SELECT current_database() AS name")).rows[0]?.name, "ezpos_test");
    await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Procurement intelligence owner");
    other = await createOwnerCtx(server.baseUrl, "Other procurement tenant");
    const reader = await createOwnerCtx(server.baseUrl, "Restricted procurement reader");
    branchReader = { ...reader, businessId: owner.businessId };
    branch = (await client.query("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId])).rows[0]!.id;
    otherBranch = await insertId("INSERT INTO locations (business_id,name) VALUES($1,'Other branch') RETURNING id", [owner.businessId]);
    const roleId = await insertId("INSERT INTO roles (business_id,name,slug) VALUES($1,'Procurement reader','savings-reader') RETURNING id", [owner.businessId]);
    await client.query("INSERT INTO role_permissions (role_id,permission_id) SELECT $1,id FROM permissions WHERE key='purchases.view'", [roleId]);
    await client.query("INSERT INTO business_memberships (business_id,user_id,role_id) VALUES($1,$2,$3)", [owner.businessId, reader.userId, roleId]);
    await client.query("INSERT INTO user_location_assignments (business_id,user_id,location_id) VALUES($1,$2,$3)", [owner.businessId, reader.userId, otherBranch]);
    supplierA = await insertId("INSERT INTO suppliers (business_id,name,status) VALUES($1,'Current supplier','active') RETURNING id", [owner.businessId]);
    supplierB = await insertId("INSERT INTO suppliers (business_id,name,status) VALUES($1,'Alternative supplier','active') RETURNING id", [owner.businessId]);
    ({ variant, product } = await seedVariant("Notebook"));
    second = (await seedVariant("Pen")).variant;
    today = (await client.query("SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date::text AS today")).rows[0]!.today;
    source = await order("SOURCE-BASELINE", supplierA, 200, 0, 12);
    await receive(source, 200, 10);
    target = await order("TARGET-BASELINE", supplierB, 185, 400, 0);
  });

  after(async () => {
    await server?.close();
    await client.end();
  });

  it("approves one historical baseline before receipt and reconciles landed cost once", async () => {
    const path = `${root}/savings/options/${target.id}`;
    const options = await api(path);
    assert.equal(options.status, 200, JSON.stringify(options.data));
    assert.equal(options.data.data.target.plannedAmount, "18900.00");
    assert.equal(options.data.data.options[0].itemId, source.itemId);
    assert.equal(options.data.data.options[0].amount, "20000.00");
    assert.equal((await api(path, "GET", undefined, other)).status, 404);
    assert.equal((await api(path, "GET", undefined, owner, otherBranch)).status, 404);
    assert.equal((await api(path, "GET", undefined, branchReader, otherBranch)).status, 403);

    const approval = { purchaseId: target.id, sourceItemId: source.itemId, baselineAmount: "20000.00", plannedAmount: "18900.00",
      category: "supplier_switch", reason: "Comparable historic order and lower reviewed quote", approve: true };
    assert.equal((await api(`${root}/savings/approve`, "POST", { ...approval, baselineAmount: "25000.00" })).status, 409);
    const attempts = await Promise.all([api(`${root}/savings/approve`, "POST", approval), api(`${root}/savings/approve`, "POST", approval)]);
    for (const result of attempts) assert.equal(result.status, 201, JSON.stringify(result.data));
    assert.deepEqual(attempts.map(({ data }) => data.data.replayed).sort(), [false, true]);
    assert.equal(attempts[0]!.data.data.id, attempts[1]!.data.data.id);
    assert.equal((await api(`${root}/savings/approve`, "POST", { ...approval, reason: "Second reason" })).status, 409);
    assert.equal((await api(`${root}/savings`)).data.data.rows[0].state, "waiting_receipts");
    const batch = await receive(target, 185, 0);
    const pending = await api(`${root}/savings`);
    assert.equal(pending.data.data.rows[0].state, "landed_pending");
    assert.equal(pending.data.data.rows[0].realized, null);

    const doc = await insertId(`INSERT INTO landed_costs (business_id,purchase_id,location_id,allocation_method,status,currency,
      total_expense_amount,total_capitalizable_amount,total_allocated_amount,created_by,posted_at)
      VALUES($1,$2,$3,'value','posted','BDT',400,400,400,$4,now()) RETURNING id`, [owner.businessId, target.id, branch, owner.userId]);
    await client.query(`INSERT INTO landed_cost_expenses (business_id,landed_cost_id,expense_type,amount,source_type,source_key)
      VALUES ($1,$2,'shipping',400,'purchase','shipping_cost')`, [owner.businessId, doc]);
    await client.query("UPDATE inventory_batches SET additional_cost_per_unit=4 WHERE id=$1", [batch]);
    const actual = await api(`${root}/savings?status=realized`);
    assert.equal(actual.status, 200, JSON.stringify(actual.data));
    assert.equal(actual.data.data.rows[0].actual, "18900.00");
    assert.equal(actual.data.data.rows[0].realized, "1100.00");
    assert.equal(actual.data.data.summary.realizedLines, 1);
    const csv = await api(`${root}/savings.csv?status=realized`);
    assert.match(csv.data, /18900\.00,1100\.00/);
    assert.equal((await client.query("SELECT count(*)::int n FROM audit_log WHERE business_id=$1 AND action='procurement_savings.approved'",
      [owner.businessId])).rows[0]?.n, 1);
    assert.equal((await client.query("SELECT count(*)::int n FROM supplier_ledger WHERE business_id=$1",
      [owner.businessId])).rows[0]?.n, 0);

    await client.query("UPDATE inventory_batches SET additional_cost_per_unit=16 WHERE id=$1", [batch]);
    const mismatch = await api(`${root}/savings?status=review`);
    assert.equal(mismatch.data.data.rows[0].state, "landed_mismatch");
    assert.equal(mismatch.data.data.rows[0].realized, null);
    await client.query(`INSERT INTO landed_cost_expenses (business_id,landed_cost_id,expense_type,amount)
      VALUES ($1,$2,'handling',1200)`, [owner.businessId, doc]);
    await client.query(`UPDATE landed_costs SET status='adjusted',total_expense_amount=1600,total_capitalizable_amount=1600,
      total_allocated_amount=1600 WHERE id=$1`, [doc]);
    const overrun = await api(`${root}/savings?status=realized`);
    assert.equal(overrun.data.data.rows[0].realized, "-100.00");

    const returned = await insertId(`INSERT INTO purchase_returns (business_id,purchase_id,supplier_id,location_id,status,total_amount)
      VALUES ($1,$2,$3,$4,'completed',185) RETURNING id`, [owner.businessId, target.id, supplierB, branch]);
    await client.query(`INSERT INTO purchase_return_items (business_id,purchase_return_id,purchase_item_id,product_id,quantity,unit_price)
      VALUES ($1,$2,$3,$4,1,185)`, [owner.businessId, returned, target.itemId, product]);
    const review = await api(`${root}/savings?status=review`);
    assert.equal(review.data.data.rows[0].state, "adjusted_quantity");
    assert.equal(review.data.data.rows[0].baseline, "20000.00");
    assert.equal(review.data.data.rows[0].realized, null);
  });

  it("separates feasible supplier savings from consolidation and deduplicates branch-only alerts", async () => {
    for (const [supplier, price, freight] of [[supplierA, 110, 50], [supplierB, 100, 30]] as const) {
      await client.query(`INSERT INTO supplier_service_locations (business_id,supplier_id,location_id) VALUES ($1,$2,$3)`,
      [owner.businessId, supplier, branch]);
      await client.query(`INSERT INTO supplier_commercial_terms (business_id,supplier_id,currency,standard_delivery_fee,payment_term_days)
        VALUES ($1,$2,'BDT',$3,30)`, [owner.businessId, supplier, freight]);
      for (const variantId of [variant, second]) {
        const catalog = await insertId(`INSERT INTO supplier_products (business_id,supplier_id,variant_id,availability,availability_checked_on)
          VALUES($1,$2,$3,'available',$4) RETURNING id`, [owner.businessId, supplier, variantId, today]);
        await client.query(`INSERT INTO supplier_purchase_units (business_id,supplier_product_id,unit_name,conversion_factor,quoted_price,quoted_on,valid_through,currency)
          VALUES($1,$2,'Piece',1,$3,$4,$4,'BDT')`, [owner.businessId, catalog, price, today]);
      }
    }
    const basket = { currentSupplierId: supplierA, lines: [{ variantId: variant, quantity: 100 }, { variantId: second, quantity: 100 }] };
    const comparison = await api(`${root}/opportunities`, "POST", basket);
    assert.equal(comparison.status, 200, JSON.stringify(comparison.data));
    const alternative = comparison.data.data.suppliers.find(({ supplierId }: { supplierId: number }) => supplierId === supplierB);
    assert.deepEqual(alternative.issues, []);
    assert.equal(alternative.landed, 20030);
    assert.equal(alternative.saving, 2020);
    assert.deepEqual(alternative.consolidation, { separate: 20060, combined: 20030, saving: 30 });
    const missingLead = await api(`${root}/opportunities`, "POST", { ...basket, requiredBy: today });
    assert.equal(missingLead.status, 200, JSON.stringify(missingLead.data));
    assert.equal(missingLead.data.data.suppliers.find(({ supplierId }: { supplierId: number }) => supplierId === supplierB).saving, null);
    const alert = { basket, threshold: 2000 };
    assert.equal((await api(`${root}/opportunities/notify`, "POST", alert)).data.data.created, true);
    assert.equal((await api(`${root}/opportunities/notify`, "POST", alert)).data.data.created, false);
    assert.ok((await api("/api/notifications")).data.data.some(({ kind }: { kind: string }) => kind === "procurement_savings_opportunity"));
    assert.ok(!(await api("/api/notifications", "GET", undefined, branchReader, otherBranch)).data.data
      .some(({ kind }: { kind: string }) => kind === "procurement_savings_opportunity"));
    await client.query(`UPDATE supplier_purchase_units SET valid_through=$3::date-1,quoted_on=$3::date-2
      WHERE business_id=$1 AND supplier_product_id IN (SELECT id FROM supplier_products WHERE business_id=$1 AND supplier_id=$2)`,
    [owner.businessId, supplierB, today]);
    const expired = await api(`${root}/opportunities`, "POST", basket);
    assert.equal(expired.status, 200, JSON.stringify(expired.data));
    assert.equal(expired.data.data.suppliers.find(({ supplierId }: { supplierId: number }) => supplierId === supplierB).saving, null);
  });

  it("reports spend and negotiation evidence and gates payable detail behind ledger permission", async () => {
    const overview = await api(`${root}/dashboard`);
    assert.equal(overview.status, 200, JSON.stringify(overview.data));
    assert.equal(overview.data.data.branch.activeSuppliers, 2);
    assert.ok(Number(overview.data.data.spend.netPurchases) > 0);
    assert.ok(overview.data.data.payables.outstanding > 0);
    const restricted = await api(`${root}/dashboard`, "GET", undefined, branchReader, otherBranch);
    assert.equal(restricted.status, 200, JSON.stringify(restricted.data));
    assert.equal(restricted.data.data.payables, null);
    assert.equal(Number(restricted.data.data.spend.netPurchases), 0);
    const quotationBasis = await api(`${root}/negotiation/${supplierA}?percent=2`);
    assert.equal(quotationBasis.status, 200, JSON.stringify(quotationBasis.data));
    assert.equal(quotationBasis.data.data.scenario.savings, "400.00");
    assert.equal(quotationBasis.data.data.variants[0].quantity, 100);
    assert.equal(quotationBasis.data.data.variants[0].shelfDays, null);
    await client.query(`UPDATE inventory_batches l SET expiry_date=(r.created_at AT TIME ZONE b.timezone)::date+17
      FROM purchase_receiving_records r JOIN businesses b ON b.id=r.business_id
      WHERE l.receiving_record_id=r.id AND r.purchase_id=$1 AND l.business_id=$2`, [source.id, owner.businessId]);
    const dated = (await api(`${root}/negotiation/${supplierA}?percent=2`)).data.data.variants[0];
    assert.equal(dated.dated, 100);
    assert.equal(dated.shelfDays, 17);
    assert.equal(dated.shortDated, 100);
    assert.equal(dated.expiredOnArrival, 0);
  });

  it("uses the existing in-app notification channel for quote expiry", async () => {
    const created = await api(rfq, "POST", { supplierIds: [supplierA], title: "Expiring supplier quote", items: [{ variantId: variant, quantity: 100 }] });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const requestId = created.data.data.id;
    const detail = await api(`${rfq}/${requestId}`);
    const quoteId = detail.data.data.offers[0].id;
    assert.equal((await api(`/api/procurement/supplier-quotations/${quoteId}/revisions`, "POST", {
      version: 0, reference: "EXPIRY", quotedOn: today, validThrough: today, items: [{ variantId: variant, quantity: 100, unitPrice: 110 }],
    })).status, 201);
    assert.equal(await runSupplierQuotationExpiryAlerts(owner.businessId), 0);
    await client.query("INSERT INTO supplier_risk_settings (business_id,enabled) VALUES ($1,true)", [owner.businessId]);
    assert.equal(await runSupplierQuotationExpiryAlerts(owner.businessId), 1);
    assert.equal(await runSupplierQuotationExpiryAlerts(owner.businessId), 0);
    const notices = await api("/api/notifications");
    assert.equal(notices.data.data.find(({ kind }: { kind: string }) => kind === "supplier_quotation_expiry").payload.requestId, requestId);
  });

  it("refuses a baseline when an unrecorded receipt batch already exists", async () => {
    const old = await order("LEGACY-RECEIPT", supplierB, 175, 0, 0);
    await client.query(`INSERT INTO inventory_batches (business_id,location_id,variant_id,purchase_item_id,batch_number,
      quantity_received,quantity_remaining,purchase_price) VALUES($1,$2,$3,$4,'legacy received lot',1,1,175)`,
    [owner.businessId, branch, variant, old.itemId]);
    const options = await api(`${root}/savings/options/${old.id}`);
    assert.equal(options.status, 200, JSON.stringify(options.data));
    assert.equal(options.data.data.eligible, false);
    assert.equal((await api(`${root}/savings/approve`, "POST", {
      purchaseId: old.id, sourceItemId: source.itemId, plannedAmount: "17500.00", baselineAmount: "20000.00",
      category: "supplier_switch", reason: "Legacy evidence should block approval", approve: true,
    })).status, 409);
  });

  it("restores procurement evidence without replacing newer approvals and protects an older full restore", async () => {
    async function awaitJob(path: string) {
      for (let step = 0; step < 120; step++) {
        const result = await api(path);
        if (["completed", "failed"].includes(result.data.data?.status)) return result.data.data;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(`Test job did not finish: ${path}`);
    }
    const start = await api("/api/backups", "POST", {});
    assert.equal(start.status, 202, JSON.stringify(start.data));
    const backup = await awaitJob(`/api/backups/${start.data.data.id}`);
    assert.equal(backup.status, "completed", JSON.stringify(backup));
    assert.equal(backup.manifest.recordCounts.procurement_savings_baselines, 1);
    assert.equal(backup.manifest.recordCounts.purchase_receiving_records, 2);
    assert.equal(backup.manifest.recordCounts.supplier_quotation_revisions, 1);
    const newTarget = await order("NEW-APPROVAL", supplierB, 175, 0, 0);
    const newer = await api(`${root}/savings/approve`, "POST", {
      purchaseId: newTarget.id, sourceItemId: source.itemId, plannedAmount: "17500.00", baselineAmount: "20000.00",
      category: "supplier_switch", reason: "Approval created after the backup", approve: true,
    });
    assert.equal(newer.status, 201, JSON.stringify(newer.data));
    const full = await api("/api/backups/restore", "POST", { backupId: backup.id, mode: "full", confirm: "RESTORE" });
    assert.equal(full.status, 202, JSON.stringify(full.data));
    const blocked = await awaitJob(`/api/backups/restore/${full.data.data.id}`);
    assert.equal(blocked.status, "failed");
    assert.match(JSON.stringify(blocked.error), /missing purchase evidence/);
    assert.equal((await client.query("SELECT count(*)::int n FROM purchases WHERE business_id=$1 AND id=$2",
      [owner.businessId, newTarget.id])).rows[0]?.n, 1);

    // Simulate a missing historical row in the disposable database.
    await client.query("DELETE FROM procurement_savings_baselines WHERE business_id=$1 AND purchase_id=$2", [owner.businessId, target.id]);
    await client.query("DELETE FROM supplier_quotation_revisions WHERE business_id=$1", [owner.businessId]);
    const selective = await api("/api/backups/restore", "POST", { backupId: backup.id, mode: "selective", modules: ["purchasing"], confirm: "RESTORE" });
    assert.equal(selective.status, 202, JSON.stringify(selective.data));
    const restored = await awaitJob(`/api/backups/restore/${selective.data.data.id}`);
    assert.equal(restored.status, "completed", JSON.stringify(restored));
    const baselines = await client.query("SELECT purchase_id,baseline_amount FROM procurement_savings_baselines WHERE business_id=$1 ORDER BY purchase_id", [owner.businessId]);
    assert.deepEqual(baselines.rows, [
      { purchase_id: target.id, baseline_amount: "20000.00" },
      { purchase_id: newTarget.id, baseline_amount: "20000.00" },
    ]);
    assert.equal((await client.query("SELECT count(*)::int n FROM supplier_quotation_revisions WHERE business_id=$1", [owner.businessId])).rows[0]?.n, 1);
  });
});
