import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import type { Browser } from "puppeteer";
import { setEmailDelivererForTests } from "../modules/purchaseComms/email.send.js";
import { setPdfBrowserFactoryForTests } from "../modules/purchaseComms/pdf.service.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { authHeaders, createOwnerCtx, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);
const rfq = "/api/procurement/quotation-requests";
const quote = (id: number) => `/api/procurement/supplier-quotations/${id}`;

describe("Supplier quotations", { skip: !enabled }, () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  let server: ReturnType<typeof startTestServer>;
  let owner: OwnerCtx;
  let other: OwnerCtx;
  let reader: OwnerCtx;
  let main: number;
  let branch: number;
  let supplierA: number;
  let supplierB: number;
  let variant: number;
  let box: number;
  let today: string;
  let yesterday: string;
  let tomorrow: string;

  async function insertId(statement: string, values: unknown[]) {
    return (await client.query<{ id: number }>(statement, values)).rows[0]!.id;
  }

  async function call(path: string, method = "GET", data?: unknown, actor = owner, location?: number) {
    const response = await fetch(server.baseUrl + path, {
      method, headers: authHeaders(actor, location === undefined ? {} : { "X-Location-Id": String(location) }),
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const payload = await response.json();
    return { status: response.status, payload };
  }

  async function requestFor(supplierIds = [supplierA, supplierB], title = "Stock for next week") {
    const created = await call(rfq, "POST", { title, supplierIds, items: [{ variantId: variant, quantity: 24 }] });
    assert.equal(created.status, 201, JSON.stringify(created.payload));
    const id: number = created.payload.data.id;
    const detail = await call(`${rfq}/${id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.payload));
    return {
      id,
      quotes: new Map<number, number>(detail.payload.data.offers.map((row: { supplierId: number; id: number }) => [row.supplierId, row.id])),
    };
  }

  function terms(reference: string, options: { package?: boolean; version?: number; expired?: boolean; quantity?: number; nonRecoverable?: boolean } = {}) {
    return {
      version: options.version ?? 0, reference, quotedOn: options.expired ? yesterday : today,
      validThrough: options.expired ? yesterday : today, expectedDeliveryDate: tomorrow, paymentTerms: "Net 30",
      documentUrl: "https://example.test/quotation.pdf", notes: "Agreed written terms",
      shipping: options.package ? 40 : 10, orderDiscount: 5,
      items: [{
        variantId: variant, quantity: options.quantity ?? (options.package ? 2 : 24),
        uomConversionId: options.package ? box : null, unitPrice: options.package ? 121 : 9.5,
        discount: 5, tax: 4, recoverableTax: options.nonRecoverable ? 0 : 4,
        ...(options.package ? { tiers: [{ minimumQuantity: 2, unitPrice: 96 }] } : {}),
      }],
    };
  }

  before(async () => {
    await client.connect();
    assert.equal((await client.query("SELECT current_database() AS name")).rows[0]?.name, "ezpos_test");
    await client.query(`INSERT INTO subscription_plans(name,slug,interval,price,currency,is_active)
      VALUES('Free trial','free-trial','monthly',0,'BDT',true) ON CONFLICT (slug) DO NOTHING`);
    await ensureRbacSeed();
    server = startTestServer();
    owner = await createOwnerCtx(server.baseUrl, "Supplier quotation owner");
    other = await createOwnerCtx(server.baseUrl, "Supplier quotation other business");
    const employee = await createOwnerCtx(server.baseUrl, "Supplier quotation employee");
    reader = { ...employee, businessId: owner.businessId };
    main = (await client.query("SELECT id FROM locations WHERE business_id=$1 AND is_default", [owner.businessId])).rows[0]!.id;
    branch = await insertId("INSERT INTO locations(business_id,name) VALUES($1,'Restricted branch') RETURNING id", [owner.businessId]);
    const role = await insertId("INSERT INTO roles(business_id,name,slug) VALUES($1,'RFQ reader','rfq-reader') RETURNING id", [owner.businessId]);
    await client.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE key='purchases.view'", [role]);
    await client.query("INSERT INTO business_memberships(business_id,user_id,role_id) VALUES($1,$2,$3)", [owner.businessId, employee.userId, role]);
    await client.query("INSERT INTO user_location_assignments(business_id,user_id,location_id) VALUES($1,$2,$3)", [owner.businessId, employee.userId, main]);
    supplierA = await insertId("INSERT INTO suppliers(business_id,name,status,phone,email) VALUES($1,'Packaging supplier','active','01712345678','supplier@example.test') RETURNING id", [owner.businessId]);
    supplierB = await insertId("INSERT INTO suppliers(business_id,name,status) VALUES($1,'Base-unit supplier','active') RETURNING id", [owner.businessId]);
    const piece = await insertId("INSERT INTO units(business_id,name,abbreviation) VALUES($1,'Piece','pc') RETURNING id", [owner.businessId]);
    const boxUnit = await insertId("INSERT INTO units(business_id,name,abbreviation) VALUES($1,'Box','box') RETURNING id", [owner.businessId]);
    const product = await insertId("INSERT INTO products(business_id,name,unit_id,status) VALUES($1,'Notebook',$2,'active') RETURNING id", [owner.businessId, piece]);
    variant = await insertId("INSERT INTO product_variants(business_id,product_id,sku,selling_price,status) VALUES($1,$2,'RFQ-NOTE',25,'active') RETURNING id", [owner.businessId, product]);
    box = await insertId(`INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,is_purchase_enabled)
      VALUES($1,$2,$3,$4,12,true) RETURNING id`, [owner.businessId, product, variant, boxUnit]);
    ({ today, yesterday, tomorrow } = (await client.query(`SELECT day::text AS today, (day-1)::text AS yesterday,
      (day+1)::text AS tomorrow FROM (SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date AS day) x`)).rows[0]);
  });

  after(async () => {
    await server?.close();
    await client.end();
  });

  it("compares equal base quantities and keeps accepted terms and revision history through a single approved order", async () => {
    const { id, quotes } = await requestFor();
    const a = quotes.get(supplierA)!;
    const b = quotes.get(supplierB)!;
    assert.equal((await call(`${quote(a)}/revisions`, "POST", terms("A-1", { package: true }))).status, 201);
    const revised = await call(`${quote(a)}/revisions`, "POST", terms("A-2", { version: 1, package: true }));
    assert.equal(revised.status, 201, JSON.stringify(revised.payload));
    assert.equal((await call(`${quote(a)}/decision`, "POST", { version: 1, decision: "accepted" })).status, 409);
    assert.equal((await call(`${quote(b)}/revisions`, "POST", terms("B-1"))).status, 201);

    await client.query(`INSERT INTO supplier_score_snapshots
      (business_id, supplier_id, location_id, period_from, period_to, captured_on, rules_version, settings_revision, evidence, captured_by)
      VALUES ($1,$2,$3,$4,$4,$4,1,1,$5,$6)`, [owner.businessId, supplierA, main, today,
      JSON.stringify({ score: { score: 82, confidence: "preliminary", coverage: 65 } }), owner.userId]);
    const compared = (await call(`${rfq}/${id}`)).payload.data;
    assert.deepEqual(compared.comparison, [a, b]);
    const aOffer = compared.offers.find((row: { id: number }) => row.id === a);
    assert.deepEqual(aOffer.summary, { payable: 226, estimatedLandedCost: 222, recoverableTax: 4, basketMatches: true });
    assert.equal(aOffer.scorecard.score.score, 82);
    assert.equal(aOffer.scorecard.capturedOn, today);
    assert.equal(aOffer.terms.items[0].baseQuantity, 24);
    assert.equal(aOffer.terms.items[0].appliedUnitPrice, 96);
    const history = (await call(`${quote(a)}/history`)).payload.data;
    assert.deepEqual(history.versions.map(({ terms }: { terms: { reference: string } }) => terms.reference), ["A-2", "A-1"]);
    assert.equal((await call(`${quote(a)}/decision`, "POST", { version: 2, decision: "under_review" })).status, 200);
    assert.equal((await call(`${quote(a)}/decision`, "POST", { version: 2, decision: "accepted" })).status, 200);
    assert.equal((await call(`${quote(a)}/revisions`, "POST", terms("A-3", { version: 2 }))).status, 409);
    assert.equal((await call(`${quote(a)}/purchase-draft/approve`, "POST", { version: 2, approve: true })).status, 409);
    const draft = await call(`${quote(a)}/purchase-draft`, "POST", { version: 2 });
    assert.equal(draft.status, 200, JSON.stringify(draft.payload));
    assert.equal(draft.payload.data.total, 226);
    assert.equal((await client.query("SELECT count(*)::int n FROM purchases WHERE business_id=$1", [owner.businessId])).rows[0].n, 0);

    const approve = () => call(`${quote(a)}/purchase-draft/approve`, "POST", { version: 2, approve: true });
    const attempts = await Promise.all([approve(), approve()]);
    for (const result of attempts) assert.equal(result.status, 200, JSON.stringify(result.payload));
    assert.deepEqual(attempts.map((result) => result.payload.data.replayed).sort(), [false, true]);
    const purchaseId = attempts[0]!.payload.data.purchase.id;
    assert.equal(attempts[1]!.payload.data.purchase.id, purchaseId);
    const purchaseDetail = await call(`/api/purchases/${purchaseId}`);
    assert.equal(purchaseDetail.status, 200, JSON.stringify(purchaseDetail.payload));
    assert.deepEqual(purchaseDetail.payload.purchase.sourceQuotation, { requestId: id, version: 2, reference: "A-2", paymentTerms: "Net 30" });
    const [row] = (await client.query(`SELECT p.total_amount::float8 AS total, p.paid_amount::float8 AS paid,
      p.location_id, p.status, i.quantity::float8, i.received_quantity::float8, i.unit_cost::float8, i.entered_unit_price::float8
      FROM purchases p JOIN purchase_items i ON i.purchase_id=p.id AND i.business_id=p.business_id WHERE p.id=$1`, [purchaseId])).rows;
    assert.deepEqual(row, { total: 226, paid: 0, location_id: main, status: "ordered",
      quantity: 24, received_quantity: 0, unit_cost: 8, entered_unit_price: 96 });
    assert.equal((await client.query("SELECT count(*)::int n FROM purchases WHERE supplier_id=$1", [supplierA])).rows[0].n, 1);
    assert.equal((await client.query("SELECT count(*)::int n FROM supplier_ledger WHERE business_id=$1", [owner.businessId])).rows[0].n, 0);
    assert.equal((await client.query("SELECT count(*)::int n FROM inventory_movements WHERE business_id=$1", [owner.businessId])).rows[0].n, 0);
  });

  it("excludes expired and unequal quantities, and blocks unsupported tax and changed packaging", async () => {
    const { id, quotes } = await requestFor();
    const a = quotes.get(supplierA)!;
    const b = quotes.get(supplierB)!;
    assert.equal((await call(`${quote(a)}/revisions`, "POST", terms("Expired", { expired: true }))).status, 201);
    assert.equal((await call(`${quote(b)}/revisions`, "POST", terms("Other quantity", { quantity: 12 }))).status, 201);
    const result = (await call(`${rfq}/${id}`)).payload.data;
    assert.deepEqual(result.comparison, []);
    assert.equal(result.offers.find((row: { id: number }) => row.id === a).status, "expired");
    assert.equal((await call(`${quote(a)}/decision`, "POST", { version: 1, decision: "accepted" })).status, 409);
    assert.equal((await call(`${quote(b)}/decision`, "POST", { version: 1, decision: "rejected" })).status, 200);
    assert.equal((await call(`${quote(a)}/revisions`, "POST", terms("Tax review", { version: 1, nonRecoverable: true }))).status, 201);
    assert.equal((await call(`${quote(a)}/decision`, "POST", { version: 2, decision: "accepted" })).status, 200);
    assert.equal((await call(`${quote(a)}/purchase-draft`, "POST", { version: 2 })).status, 409);

    const next = await requestFor([supplierA]);
    const packaging = next.quotes.get(supplierA)!;
    assert.equal((await call(`${quote(packaging)}/revisions`, "POST", terms("Before unit edit", { package: true }))).status, 201);
    assert.equal((await call(`${quote(packaging)}/decision`, "POST", { version: 1, decision: "accepted" })).status, 200);
    assert.equal((await call(`${quote(packaging)}/purchase-draft`, "POST", { version: 1 })).status, 200);
    await client.query("UPDATE product_unit_conversions SET is_purchase_enabled=false WHERE id=$1", [box]);
    try {
      assert.equal((await call(`${quote(packaging)}/purchase-draft/approve`, "POST", { version: 1, approve: true })).status, 409);
    } finally {
      await client.query("UPDATE product_unit_conversions SET is_purchase_enabled=true WHERE id=$1", [box]);
    }
  });

  it("enforces tenant, branch and action permissions and tracks provider and user evidence separately", async () => {
    const { id, quotes } = await requestFor([supplierA], "<RFQ fixture>");
    const a = quotes.get(supplierA)!;
    assert.equal((await call(`${rfq}/${id}`, "GET", undefined, other)).status, 404);
    assert.equal((await call(`${rfq}/${id}`, "GET", undefined, owner, branch)).status, 404);
    assert.equal((await call(`${quote(a)}/history`, "GET", undefined, owner, branch)).status, 404);
    assert.equal((await call(`${rfq}/${id}`, "GET", undefined, reader, branch)).status, 403);
    assert.equal((await call(`${rfq}/${id}`, "GET", undefined, reader)).status, 200);
    assert.equal((await call(`${quote(a)}/revisions`, "POST", terms("Denied"), reader)).status, 403);
    assert.equal((await call(`${quote(a)}/communications`, "POST", { channel: "email" }, reader)).status, 403);
    assert.equal((await call(`${quote(a)}/purchase-draft/approve`, "POST", { version: 1, approve: true }, reader)).status, 403);

    const wa = await call(`${quote(a)}/communications`, "POST", { channel: "whatsapp" });
    assert.equal(wa.status, 201, JSON.stringify(wa.payload));
    assert.equal(wa.payload.data.status, "prepared");
    assert.match(wa.payload.data.url, /^https:\/\/wa\.me\/8801712345678\?/);
    assert.equal((await call(`${rfq}/${id}`)).payload.data.offers[0].status, "draft");
    const confirmation = await call(`${quote(a)}/communications/${wa.payload.data.id}/confirm`, "POST");
    assert.equal(confirmation.status, 200);
    assert.equal((await call(`${rfq}/${id}`)).payload.data.offers[0].status, "requested");

    let delivered = 0;
    let rendered = "";
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    setPdfBrowserFactoryForTests(async () => ({
      newPage: async () => ({
        setContent: async (html: string) => { rendered = html; },
        pdf: async () => Buffer.from("%PDF-1.4 fixture"),
        close: async () => {},
      }),
    } as unknown as Browser));
    setEmailDelivererForTests(async (input) => {
      delivered++;
      assert.equal(input.to, "supplier@example.test");
      assert.equal(Buffer.from(input.attachments[0]!.content, "base64").toString(), "%PDF-1.4 fixture");
      if (delivered === 1) return { ok: false, provider: "fixture" };
      entered.resolve();
      await release.promise;
      return { ok: true, provider: "fixture", messageId: "fixture-message" };
    });
    try {
      const failed = await call(`${quote(a)}/communications`, "POST", { channel: "email" });
      assert.equal(failed.status, 201, JSON.stringify(failed.payload));
      assert.equal(failed.payload.data.status, "failed");
      assert.equal((await call(`${quote(a)}/communications`, "POST", { channel: "email" })).status, 409);
      assert.equal(delivered, 1);

      const retry = call(`${quote(a)}/communications`, "POST", { channel: "email", resend: true });
      const first = await Promise.race([entered.promise.then(() => null), retry]);
      assert.equal(first, null, JSON.stringify(first));
      try {
        assert.equal((await call(`${quote(a)}/communications`, "POST", { channel: "email", resend: true })).status, 409);
      } finally {
        release.resolve();
      }
      const email = await retry;
      assert.equal(email.status, 201, JSON.stringify(email.payload));
      assert.equal(email.payload.data.status, "sent");
      assert.match(rendered, /&lt;RFQ fixture&gt;/);
      assert.equal((await call(`${quote(a)}/communications`, "POST", { channel: "email" })).status, 409);
      assert.equal(delivered, 2);
    } finally {
      setPdfBrowserFactoryForTests(null);
      setEmailDelivererForTests(null);
    }
    const history = (await call(`${quote(a)}/history`)).payload.data;
    assert.deepEqual(history.messages.map(({ status }: { status: string }) => status), ["sent", "failed", "confirmed"]);
  });

  it("retains quotation reads when a subscription becomes read-only and blocks all quotation mutations", async () => {
    const { id, quotes } = await requestFor([supplierA]);
    const a = quotes.get(supplierA)!;
    const subscription = await client.query("UPDATE subscriptions SET status='expired' WHERE business_id=$1 AND status='trialing' RETURNING id", [owner.businessId]);
    assert.equal(subscription.rowCount, 1);
    try {
      assert.equal((await call(`${rfq}/${id}`)).status, 200);
      assert.equal((await call(`${quote(a)}/revisions`, "POST", terms("Read-only"))).status, 403);
      assert.equal((await call(`${quote(a)}/communications`, "POST", { channel: "email" })).status, 403);
      assert.equal((await call(`${quote(a)}/purchase-draft/approve`, "POST", { version: 1, approve: true })).status, 403);
    } finally {
      await client.query("UPDATE subscriptions SET status='trialing' WHERE id=$1", [subscription.rows[0].id]);
    }
  });
});
