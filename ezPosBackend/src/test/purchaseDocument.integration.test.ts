/**
 * Purchase order document integration tests (Phase P1): the HTML preview
 * endpoint, the PDF endpoint (with the Chromium engine REPLACED by a fake
 * — CI has no browser), and the tenancy guarantees. The real-Chromium
 * render path is verified manually/local, not here.
 *
 * Double-guarded like the other suites. Plain `npm test` NEVER runs this.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ensureRbacSeed } from "../rbac/seed.js";
import { connectTestDb } from "./helpers/db.js";
import { createOwnerCtx, postJson, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";
import { setPdfBrowserFactoryForTests } from "../modules/purchaseComms/pdf.service.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("purchase order document integration", { skip: !runIntegration }, () => {
  let closeServer: (() => Promise<void>) | null = null;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;

  before(async () => {
    pg = await connectTestDb();
    await ensureRbacSeed();
    const server = startTestServer();
    baseUrl = server.baseUrl;
    closeServer = server.close;

    // PDF endpoint test runs with a FAKE browser — the engine boundary is
    // `renderHtmlToPdf`, so the route plumbing is testable without Chromium.
    setPdfBrowserFactoryForTests(async () =>
      ({
        newPage: async () => ({
          setContent: async () => {},
          pdf: async () => Buffer.from("%PDF-FAKE-TEST"),
          close: async () => {},
        }),
        close: async () => {},
      }) as unknown as import("puppeteer").Browser,
    );
  });

  after(async () => {
    setPdfBrowserFactoryForTests(null);
    await closeServer?.();
    await pg?.end();
    pg = null;
  });

  let counter = 0;

  async function rawGet(ctx: OwnerCtx, path: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      headers: {
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
      },
    });
  }

  async function seedVariant(businessId: number): Promise<number> {
    const location = (
      await pg!.query(
        "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
        [businessId],
      )
    ).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status)
       VALUES ($1, $2, 'physical', 'none', 'active') RETURNING id`,
      [businessId, `Doc Product ${Date.now()}-${(counter += 1)}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 150, true, 'active') RETURNING id`,
      [
        businessId,
        product.rows[0]!.id,
        `DOCSKU-${Date.now()}-${(counter += 1)}`,
      ],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, 0, 0)`,
      [businessId, variant.rows[0]!.id, location.id],
    );
    return variant.rows[0]!.id as number;
  }

  let owner: OwnerCtx;
  let otherOwner: OwnerCtx;
  let purchaseId = 0;
  let poNumber = "";
  const supplierName = `Doc Supplier ${Date.now()}-${(counter += 1)}`;

  before(async () => {
    owner = await createOwnerCtx(baseUrl, `Doc Biz A ${Date.now()}`);
    otherOwner = await createOwnerCtx(baseUrl, `Doc Biz B ${Date.now()}`);
    const variantId = await seedVariant(owner.businessId);
    const supplier = await postJson(baseUrl, owner, "/api/contacts/supplier", {
      supplierName,
      phone: "01711000000",
      email: `docsupplier-${Date.now()}@example.test`,
      address: "Supplier address, Dhaka",
    });
    assert.equal(supplier.status, 201);
    const supplierId = Number(supplier.body?.data?.supplierId);
    const purchase = await postJson(baseUrl, owner, "/api/purchases", {
      items: [{ variantId, quantity: 10, purchasePrice: 100 }],
      supplierId,
      purchaseDate: new Date().toISOString(),
      notes: "Please confirm availability",
    });
    assert.equal(purchase.status, 201, JSON.stringify(purchase.body));
    purchaseId = Number(purchase.body.data.id);
    poNumber = String(purchase.body.data.purchaseOrderNumber);
    assert.ok(poNumber, "purchase order number missing");
  });

  it("serves the PO document HTML to owners with purchases.view", async () => {
    const res = await rawGet(owner, `/api/purchases/${purchaseId}/document`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.match(html, /PURCHASE ORDER/);
    assert.match(html, new RegExp(poNumber));
    assert.match(html, new RegExp(supplierName));
    // Deliver-to falls back to the business default location.
    assert.match(html, /Deliver to/);
  });

  it("serves the PDF endpoint through the engine boundary", async () => {
    const res = await rawGet(owner, `/api/purchases/${purchaseId}/document.pdf`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/pdf/);
    const disposition = res.headers.get("content-disposition") ?? "";
    assert.match(disposition, /attachment/);
    assert.match(disposition, new RegExp(poNumber.replace(/[-]/g, "\\-")));
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.toString("utf8", 0, 4).startsWith("%PDF"));
  });

  it("blocks cross-business access with a 404", async () => {
    const res = await rawGet(otherOwner, `/api/purchases/${purchaseId}/document`);
    assert.equal(res.status, 404);
    const pdf = await rawGet(otherOwner, `/api/purchases/${purchaseId}/document.pdf`);
    assert.equal(pdf.status, 404);
  });

  it("requires authentication", async () => {
    const res = await fetch(`${baseUrl}/api/purchases/${purchaseId}/document`);
    assert.equal(res.status, 401);
  });

  it("falls through to 404 for non-numeric purchase ids (numeric guard)", async () => {
    const res = await rawGet(owner, "/api/purchases/not-an-id/document");
    assert.equal(res.status, 404);
  });
});
