/**
 * WhatsApp Click-to-Chat integration tests (Phase P2): the draft →
 * prepared → opened → confirmed evidence chain on real HTTP, the guard
 * rails (no supplier, received/cancelled purchases, validation), history
 * listing, and tenancy. Double-guarded like the other suites — plain
 * `npm test` NEVER runs this.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ensureRbacSeed } from "../rbac/seed.js";
import { connectTestDb } from "./helpers/db.js";
import { createOwnerCtx, getJson, postJson, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("purchase WhatsApp communication integration", { skip: !runIntegration }, () => {
  let closeServer: (() => Promise<void>) | null = null;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;

  before(async () => {
    pg = await connectTestDb();
    await ensureRbacSeed();
    const server = startTestServer();
    baseUrl = server.baseUrl;
    closeServer = server.close;
  });

  after(async () => {
    await closeServer?.();
    await pg?.end();
    pg = null;
  });

  let counter = 0;

  async function createSupplier(
    ctx: OwnerCtx,
    overrides: { phone?: string | null; whatsappNumber?: string | null } = {},
  ): Promise<number> {
    const payload: Record<string, unknown> = {
      supplierName: `WA Supplier ${Date.now()}-${(counter += 1)}`,
      phone: "01711000000",
      email: `wasupplier-${Date.now()}-${(counter += 1)}@example.test`,
      address: "WA test address",
    };
    if (overrides.phone !== undefined) payload.phone = overrides.phone;
    const { status, body } = await postJson(baseUrl, ctx, "/api/contacts/supplier", payload);
    assert.equal(status, 201, JSON.stringify(body));
    // Migration 0101 column — set directly when the fixture needs the
    // dedicated WhatsApp number (the supplier API does not expose it yet).
    if (overrides.whatsappNumber !== undefined) {
      await pg!.query("UPDATE suppliers SET whatsapp_number = $1 WHERE id = $2", [
        overrides.whatsappNumber,
        Number(body?.data?.supplierId),
      ]);
    }
    return Number(body?.data?.supplierId);
  }

  async function createPurchase(
    ctx: OwnerCtx,
    variantId: number,
    supplierId: number | null,
  ): Promise<{ id: number; poNumber: string }> {
    const { status, body } = await postJson(baseUrl, ctx, "/api/purchases", {
      items: [{ variantId, quantity: 10, purchasePrice: 100 }],
      supplierId,
      purchaseDate: new Date().toISOString(),
    });
    assert.equal(status, 201, JSON.stringify(body));
    return {
      id: Number(body.data.id),
      poNumber: String(body.data.purchaseOrderNumber),
    };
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
      [businessId, `WA Product ${Date.now()}-${(counter += 1)}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 150, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `WASKU-${Date.now()}-${(counter += 1)}`],
    );
    return variant.rows[0]!.id as number;
  }

  // ---- Scenario A: full evidence chain -------------------------------------
  let owner: OwnerCtx;
  let otherOwner: OwnerCtx;
  let purchaseId = 0;
  let poNumber = "";
  let communicationId = 0;

  before(async () => {
    owner = await createOwnerCtx(baseUrl, `WA Biz A ${Date.now()}`);
    otherOwner = await createOwnerCtx(baseUrl, `WA Biz B ${Date.now()}`);
    const variantId = await seedVariant(owner.businessId);
    const supplierId = await createSupplier(owner, {
      phone: "01711000000",
      whatsappNumber: "01882000000",
    });
    const purchase = await createPurchase(owner, variantId, supplierId);
    purchaseId = purchase.id;
    poNumber = purchase.poNumber;
  });

  it("serves a draft resolved from the supplier's WhatsApp number with the template", async () => {
    const { status, body } = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-draft`,
    );
    assert.equal(status, 200);
    const draft = body.data;
    assert.equal(draft.canSend, true);
    assert.equal(draft.recipientPhone, "8801882000000");
    assert.equal(draft.recipientSource, "whatsapp_number");
    assert.equal(draft.alternativePhone, "8801711000000");
    // Bangla-first built-in (owner decision) with the PO variables filled.
    assert.match(draft.message, /আসসালামু আলাইকুম WA Supplier/);
    assert.match(draft.message, new RegExp(`ক্রয়াদেশ নম্বর: ${poNumber}`));
    assert.match(draft.message, /পণ্য তালিকা:/);
    assert.match(draft.message, / × /, "per-line breakdown present");
    assert.match(draft.message, /ধন্যবাদ,/);
    assert.equal(draft.usesCustomTemplate, false);
    assert.equal(draft.purchaseRevision, 1);
  });

  it("records a prepared communication and returns the wa.me link", async () => {
    const { status, body } = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-prepared`,
      { message: "PO details, please confirm availability.", useWhatsAppNumber: false },
    );
    assert.equal(status, 201, JSON.stringify(body));
    communicationId = Number(body.data.id);
    assert.equal(body.data.status, "prepared");
    assert.equal(body.data.recipientPhone, "8801711000000");
    assert.ok(body.data.waMeUrl.startsWith("https://wa.me/8801711000000?text="));
    // The chosen (non-default) recipient must appear in the record.
    const list = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications`,
    );
    assert.equal(list.body.data.total, 1);
    const record = list.body.data.communications[0];
    assert.equal(record.recipient, "8801711000000");
    assert.equal(record.status, "prepared");
    assert.match(record.messageSnapshot, /confirm availability/);
    assert.equal(record.actorName, "Test Owner");
  });

  it("transitions prepared → opened → confirmed and is idempotent at each step", async () => {
    const opened = await fetch(`${baseUrl}/api/purchases/${purchaseId}/communications/${communicationId}/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({ status: "opened" }),
    });
    assert.equal(opened.status, 200);
    assert.equal((await opened.json()).data.status, "opened");

    // Repeat opened — idempotent no-op.
    const openedAgain = await fetch(`${baseUrl}/api/purchases/${purchaseId}/communications/${communicationId}/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({ status: "opened" }),
    });
    assert.equal(openedAgain.status, 200);

    const confirmed = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/${communicationId}/confirm-sent`,
      {},
    );
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.data.status, "confirmed");
    assert.ok(confirmed.body.data.sentAt, "sentAt must be set on confirmation");

    // Repeat confirm — idempotent no-op (no duplicate rows).
    const confirmedAgain = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/${communicationId}/confirm-sent`,
      {},
    );
    assert.equal(confirmedAgain.status, 200);

    // opened can no longer change after confirmation.
    const lateOpen = await fetch(`${baseUrl}/api/purchases/${purchaseId}/communications/${communicationId}/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({ status: "opened" }),
    });
    assert.equal(lateOpen.status, 409);

    const list = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications`,
    );
    assert.equal(list.body.data.total, 1, "confirm must not create duplicate records");
    assert.equal(list.body.data.communications[0].status, "confirmed");
  });

  it("rejects an invalid message payload", async () => {
    const empty = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-prepared`,
      { message: "   " },
    );
    assert.equal(empty.status, 400);
    const tooLong = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-prepared`,
      { message: "x".repeat(4001) },
    );
    assert.equal(tooLong.status, 400);
    const badStatus = await fetch(`${baseUrl}/api/purchases/${purchaseId}/communications/1/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({ status: "delivered" }),
    });
    assert.equal(badStatus.status, 400, "delivered must never be claimable");
  });

  it("blocks cross-business access with 404", async () => {
    const draft = await getJson(
      baseUrl,
      otherOwner,
      `/api/purchases/${purchaseId}/communications/whatsapp-draft`,
    );
    assert.equal(draft.status, 404);
    const prepared = await postJson(
      baseUrl,
      otherOwner,
      `/api/purchases/${purchaseId}/communications/whatsapp-prepared`,
      { message: "hi" },
    );
    assert.equal(prepared.status, 404);
    const confirm = await postJson(
      baseUrl,
      otherOwner,
      `/api/purchases/${purchaseId}/communications/${communicationId}/confirm-sent`,
      {},
    );
    assert.equal(confirm.status, 404);
  });

  // ---- Scenario B: guard rails ---------------------------------------------

  it("refuses walk-in purchases without a supplier", async () => {
    const variantId = await seedVariant(owner.businessId);
    const purchase = await createPurchase(owner, variantId, null);
    const draft = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchase.id}/communications/whatsapp-draft`,
    );
    assert.equal(draft.body.data.canSend, false);
    assert.match(draft.body.data.reason, /no supplier/);
    const prepared = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchase.id}/communications/whatsapp-prepared`,
      { message: "hi" },
    );
    assert.equal(prepared.status, 400);
  });

  it("refuses suppliers with no usable number", async () => {
    const variantId = await seedVariant(owner.businessId);
    const supplierId = await createSupplier(owner, { phone: null });
    const purchase = await createPurchase(owner, variantId, supplierId);
    const draft = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchase.id}/communications/whatsapp-draft`,
    );
    assert.equal(draft.body.data.canSend, false);
    assert.match(draft.body.data.reason, /number on file/);
    const prepared = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchase.id}/communications/whatsapp-prepared`,
      { message: "hi" },
    );
    assert.equal(prepared.status, 400);
  });

  it("refuses fully received and fully cancelled purchases", async () => {
    const variantId = await seedVariant(owner.businessId);
    const supplierId = await createSupplier(owner);
    const purchase = await createPurchase(owner, variantId, supplierId);
    // Fully received: status flips through the normal lifecycle gate.
    await pg!.query("UPDATE purchases SET status = 'received' WHERE id = $1", [purchase.id]);
    const receivedDraft = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchase.id}/communications/whatsapp-draft`,
    );
    assert.equal(receivedDraft.body.data.canSend, false);
    const receivedPrepare = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchase.id}/communications/whatsapp-prepared`,
      { message: "hi" },
    );
    assert.equal(receivedPrepare.status, 409);

    // Fully cancelled: zero received, some cancelled quantity.
    await pg!.query(
      `UPDATE purchase_items SET cancelled_quantity = quantity, received_quantity = 0 WHERE purchase_id = $1`,
      [purchase.id],
    );
    const cancelledPrepare = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchase.id}/communications/whatsapp-prepared`,
      { message: "hi" },
    );
    assert.equal(cancelledPrepare.status, 409);
  });

  it("uses the business's saved default message and resets to the built-in", async () => {
    const customBody = "প্রিয় {{supplier_name}}, ক্রয়াদেশ {{po_number}} পাঠানো হলো। রুমাল দয়া করে নিশ্চিত করুন।";
    const save = await fetch(`${baseUrl}/api/purchases/communication-templates`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({ channel: "whatsapp", body: customBody }),
    });
    assert.equal(save.status, 200, await save.text());

    const draft = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-draft`,
    );
    assert.equal(draft.body.data.usesCustomTemplate, true);
    assert.match(draft.body.data.message, new RegExp(`ক্রয়াদেশ ${poNumber} পাঠানো হলো`));
    assert.match(draft.body.data.message, /প্রিয় WA Supplier/, "variables substituted");

    // The Comms settings endpoint accepts the same key (shared storage).
    const commsSave = await fetch(`${baseUrl}/api/comms/templates`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({
        templateKey: "purchase_order",
        channel: "whatsapp",
        name: "Purchase order message",
        body: "কমস সেটিংস থেকে সম্পাদিত {{po_number}}",
        isActive: true,
      }),
    });
    assert.equal(commsSave.status, 200, await commsSave.text());
    const draft2 = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-draft`,
    );
    assert.match(draft2.body.data.message, /কমস সেটিংস থেকে সম্পাদিত/);

    // Reset → built-in Bangla returns.
    const reset = await fetch(`${baseUrl}/api/purchases/communication-templates/whatsapp`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
    });
    assert.equal(reset.status, 200);
    const draft3 = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-draft`,
    );
    assert.equal(draft3.body.data.usesCustomTemplate, false);
    assert.match(draft3.body.data.message, /আসসালামু আলাইকুম/);
  });

  it("paginates the history with limit and offset (latest first)", async () => {
    await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-prepared`,
      { message: "pagination extra 1" },
    );
    await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/whatsapp-prepared`,
      { message: "pagination extra 2" },
    );
    const page1 = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications?limit=2&offset=0`,
    );
    assert.equal(page1.body.data.total, 3);
    assert.equal(page1.body.data.communications.length, 2);
    const page2 = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications?limit=2&offset=2`,
    );
    assert.equal(page2.body.data.communications.length, 1);
    // Latest first: pages never repeat a record.
    const ids = [
      ...page1.body.data.communications.map((c: { id: number }) => c.id),
      ...page2.body.data.communications.map((c: { id: number }) => c.id),
    ];
    assert.equal(new Set(ids).size, 3);
  });

  it("requires authentication", async () => {
    const res = await fetch(
      `${baseUrl}/api/purchases/${purchaseId}/communications`,
    );
    assert.equal(res.status, 401);
  });
});
