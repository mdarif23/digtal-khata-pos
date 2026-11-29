/**
 * Purchase order email integration tests (Phase P3): draft, send with the
 * PDF attachment (PDF engine + email transport both REPLACED by fakes —
 * CI has neither Chromium nor network), honest failed-send recording,
 * retry-as-new-record, the duplicate-send guard, sender resolution, and
 * tenancy. Double-guarded like the other suites — plain `npm test` NEVER
 * runs this.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ensureRbacSeed } from "../rbac/seed.js";
import { connectTestDb } from "./helpers/db.js";
import { createOwnerCtx, getJson, postJson, type OwnerCtx } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";
import { setPdfBrowserFactoryForTests } from "../modules/purchaseComms/pdf.service.js";
import {
  resolveEmailSender,
  setEmailDelivererForTests,
  type POEmailDeliveryResult,
  type ResolvedEmailSender,
} from "../modules/purchaseComms/email.send.js";
import { encryptConfig } from "../services/comms.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

interface CapturedEmail {
  to: string;
  subject: string;
  attachments: { filename: string; content: string }[];
  sender: ResolvedEmailSender;
  result: POEmailDeliveryResult;
}

describe("purchase order email integration", { skip: !runIntegration }, () => {
  let closeServer: (() => Promise<void>) | null = null;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;
  let sent: CapturedEmail[] = [];

  before(async () => {
    pg = await connectTestDb();
    await ensureRbacSeed();
    const server = startTestServer();
    baseUrl = server.baseUrl;
    closeServer = server.close;

    // PDF engine fake (same as the document suite) — no Chromium in CI.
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

    // Email transport fake — captures everything it is handed.
    setEmailDelivererForTests(async (message, sender) => {
      const result: POEmailDeliveryResult = {
        ok: true,
        provider: "resend",
        messageId: `msg-${sent.length + 1}`,
      };
      sent.push({ ...message, sender, result });
      return result;
    });
  });

  after(async () => {
    setEmailDelivererForTests(null);
    setPdfBrowserFactoryForTests(null);
    await closeServer?.();
    await pg?.end();
    pg = null;
  });

  let counter = 0;

  async function createSupplier(ctx: OwnerCtx): Promise<number> {
    const { status, body } = await postJson(baseUrl, ctx, "/api/contacts/supplier", {
      supplierName: `Mail Supplier ${Date.now()}-${(counter += 1)}`,
      phone: "01711000000",
      email: `mailsupplier-${Date.now()}-${(counter += 1)}@example.test`,
      address: "Mail test address",
    });
    assert.equal(status, 201, JSON.stringify(body));
    return Number(body?.data?.supplierId);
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
      [businessId, `Mail Product ${Date.now()}-${(counter += 1)}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 150, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `MAILSKU-${Date.now()}-${(counter += 1)}`],
    );
    return variant.rows[0]!.id as number;
  }

  let owner: OwnerCtx;
  let otherOwner: OwnerCtx;
  let purchaseId = 0;
  let poNumber = "";
  let supplierEmail = "";

  before(async () => {
    owner = await createOwnerCtx(baseUrl, `Mail Biz A ${Date.now()}`);
    otherOwner = await createOwnerCtx(baseUrl, `Mail Biz B ${Date.now()}`);
    const variantId = await seedVariant(owner.businessId);
    const supplierId = await createSupplier(owner);
    const supplierRow = await pg!.query(
      "SELECT email FROM suppliers WHERE id = $1",
      [supplierId],
    );
    supplierEmail = String(supplierRow.rows[0]!.email);
    const purchase = await postJson(baseUrl, owner, "/api/purchases", {
      items: [{ variantId, quantity: 10, purchasePrice: 100 }],
      supplierId,
      purchaseDate: new Date().toISOString(),
    });
    assert.equal(purchase.status, 201, JSON.stringify(purchase.body));
    purchaseId = Number(purchase.body.data.id);
    poNumber = String(purchase.body.data.purchaseOrderNumber);
  });

  it("serves an email draft with the supplier's stored email and the template", async () => {
    const { status, body } = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email-draft`,
    );
    assert.equal(status, 200);
    const draft = body.data;
    assert.equal(draft.canSend, true);
    assert.equal(draft.to, supplierEmail);
    // Bangla-first built-in (owner decision).
    assert.match(draft.subject, new RegExp(`ক্রয়াদেশ ${poNumber}`));
    assert.match(draft.message, new RegExp(`ক্রয়াদেশ ${poNumber} সংযুক্ত করা হলো`));
    assert.match(draft.message, /PDF সংযুক্ত আছে/);
    assert.equal(draft.usesCustomTemplate, false);
    assert.equal(draft.attachmentFilename, `${poNumber}.pdf`);
    assert.equal(draft.purchaseRevision, 1);
  });

  it("sends with the PDF attached, records sent, and captures the provider message id", async () => {
    const { status, body } = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email`,
      {
        to: supplierEmail,
        subject: `Purchase Order ${poNumber} - Mail Biz`,
        message: "Please find attached our purchase order.",
      },
    );
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.data.status, "sent");
    assert.equal(body.data.providerMessageId, "msg-1");
    assert.equal(body.data.attachmentFilename, `${poNumber}.pdf`);
    assert.equal(body.data.dryRun, false);

    const captured = sent[0]!;
    assert.equal(captured.to, supplierEmail);
    assert.equal(captured.sender.kind, "platform", "no comms provider row → platform sender");
    assert.equal(captured.attachments.length, 1);
    assert.equal(captured.attachments[0]!.filename, `${poNumber}.pdf`);
    const decoded = Buffer.from(captured.attachments[0]!.content, "base64");
    assert.ok(decoded.toString("utf8", 0, 5).startsWith("%PDF"));

    const history = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications`,
    );
    const record = history.body.data.communications[0];
    assert.equal(record.channel, "email");
    assert.equal(record.status, "sent");
    assert.equal(record.providerMessageId, "msg-1");
    assert.ok(record.sentAt, "sentAt set on success");
  });

  it("records provider failures honestly and retries as a NEW record", async () => {
    // Distinct recipient — test 2's successful send to the supplier's
    // address is still inside the duplicate-guard window.
    const failRecipient = `fail-${Date.now()}-${(counter += 1)}@example.test`;
    // Force a failure.
    setEmailDelivererForTests(async () => ({
      ok: false,
      provider: "resend",
      error: "Resend responded 500: boom",
    }));
    const failed = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email`,
      {
        to: failRecipient,
        subject: `Purchase Order ${poNumber} - Mail Biz`,
        message: "This one will fail.",
      },
    );
    assert.equal(failed.status, 201, `body: ${JSON.stringify(failed.body)}`);
    assert.equal(failed.body.data.status, "failed");
    assert.match(failed.body.data.errorMessage, /boom/);
    const failedId = Number(failed.body.data.id);

    // Retry → success → a NEW record (each attempt separate).
    setEmailDelivererForTests(async (message, sender) => {
      const result: POEmailDeliveryResult = {
        ok: true,
        provider: "resend",
        messageId: `msg-${sent.length + 1}`,
      };
      sent.push({ ...message, sender, result });
      return result;
    });
    const retried = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/${failedId}/retry`,
      {},
    );
    assert.equal(retried.status, 201, JSON.stringify(retried.body));
    assert.equal(retried.body.data.status, "sent");
    assert.notEqual(Number(retried.body.data.id), failedId);

    const history = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications`,
    );
    const statuses = history.body.data.communications.map(
      (c: { status: string }) => c.status,
    );
    assert.ok(statuses.includes("failed"), "the failed attempt stays in history");
    assert.equal(
      history.body.data.total,
      statuses.length,
      "history count matches rows",
    );
  });

  it("guards accidental duplicate sends (409 DUPLICATE_SEND) and allows explicit resend", async () => {
    const duplicate = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email`,
      {
        to: supplierEmail,
        subject: `Purchase Order ${poNumber} - Mail Biz`,
        message: "Second email to the same address.",
      },
    );
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, "DUPLICATE_SEND");

    const explicit = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email`,
      {
        to: supplierEmail,
        subject: `Purchase Order ${poNumber} - Mail Biz`,
        message: "Second email to the same address.",
        confirmDuplicate: true,
      },
    );
    assert.equal(explicit.status, 201);
    assert.equal(explicit.body.data.status, "sent");
  });

  it("refuses retrying a sent email", async () => {
    const history = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications`,
    );
    const sentRecord = history.body.data.communications.find(
      (c: { channel: string; status: string }) =>
        c.channel === "email" && c.status === "sent",
    );
    assert.ok(sentRecord, "a sent email exists");
    const retry = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/${sentRecord.id}/retry`,
      {},
    );
    assert.equal(retry.status, 409);
  });

  it("validates the payload strictly", async () => {
    const badEmail = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email`,
      { to: "not-an-email", subject: "s", message: "m" },
    );
    assert.equal(badEmail.status, 400);
    const emptySubject = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email`,
      { to: supplierEmail, subject: "  ", message: "m" },
    );
    assert.equal(emptySubject.status, 400);
  });

  it("prefers the business's comms resend provider row over the platform", async () => {
    await pg!.query(
      `INSERT INTO comm_providers (business_id, channel, provider_key, config_encrypted, is_default, is_active)
       VALUES ($1, 'email', 'resend', $2, true, true)`,
      [
        owner.businessId,
        encryptConfig({ apiKey: "re_test_key", from: "po@biz.example.test" }),
      ],
    );
    try {
      const sender = await resolveEmailSender(owner.businessId);
      assert.equal(sender.kind, "resend");
      assert.equal(sender.from, "po@biz.example.test");

      const before = sent.length;
      const { status, body } = await postJson(
        baseUrl,
        owner,
        `/api/purchases/${purchaseId}/communications/email`,
        {
          to: `other-${Date.now()}@example.test`,
          subject: `Purchase Order ${poNumber} - Mail Biz`,
          message: "Via the business provider.",
          confirmDuplicate: true,
        },
      );
      assert.equal(status, 201, JSON.stringify(body));
      const captured = sent[before]!;
      assert.equal(captured.sender.kind, "resend");
      assert.equal(captured.sender.from, "po@biz.example.test");
    } finally {
      await pg!.query(
        "DELETE FROM comm_providers WHERE business_id = $1 AND channel = 'email'",
        [owner.businessId],
      );
    }
  });

  it("uses the business's saved default email body and resets to the built-in", async () => {
    const customBody = "Dear {{supplier_name}}, attached PO {{po_number}}. Please confirm.";
    const save = await fetch(`${baseUrl}/api/purchases/communication-templates`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({ channel: "email", body: customBody }),
    });
    assert.equal(save.status, 200, await save.text());

    const draft = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email-draft`,
    );
    assert.equal(draft.body.data.usesCustomTemplate, true);
    assert.match(draft.body.data.message, new RegExp(`attached PO ${poNumber}`));
    // The subject stays the Bangla-first built-in (no custom subject key).
    assert.match(draft.body.data.subject, /ক্রয়াদেশ/);

    const reset = await fetch(`${baseUrl}/api/purchases/communication-templates/email`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
    });
    assert.equal(reset.status, 200);
    const draft2 = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${purchaseId}/communications/email-draft`,
    );
    assert.equal(draft2.body.data.usesCustomTemplate, false);
    assert.match(draft2.body.data.message, /PDF সংযুক্ত আছে/);
  });

  it("blocks cross-business access with 404", async () => {
    const draft = await getJson(
      baseUrl,
      otherOwner,
      `/api/purchases/${purchaseId}/communications/email-draft`,
    );
    assert.equal(draft.status, 404);
    const send = await postJson(
      baseUrl,
      otherOwner,
      `/api/purchases/${purchaseId}/communications/email`,
      { to: "x@example.test", subject: "s", message: "m" },
    );
    assert.equal(send.status, 404);
    const retry = await postJson(
      baseUrl,
      otherOwner,
      `/api/purchases/${purchaseId}/communications/1/retry`,
      {},
    );
    assert.equal(retry.status, 404);
  });

  it("blocks walk-in purchases (no supplier) from email", async () => {
    const variantId = await seedVariant(owner.businessId);
    const purchase = await postJson(baseUrl, owner, "/api/purchases", {
      items: [{ variantId, quantity: 5, purchasePrice: 50 }],
      supplierId: null,
      purchaseDate: new Date().toISOString(),
    });
    assert.equal(purchase.status, 201);
    const walkInId = Number(purchase.body.data.id);
    const draft = await getJson(
      baseUrl,
      owner,
      `/api/purchases/${walkInId}/communications/email-draft`,
    );
    assert.equal(draft.body.data.canSend, false);
    assert.match(draft.body.data.reason, /no supplier/);
    const send = await postJson(
      baseUrl,
      owner,
      `/api/purchases/${walkInId}/communications/email`,
      { to: "x@example.test", subject: "s", message: "m" },
    );
    assert.equal(send.status, 400);
  });

  it("requires authentication", async () => {
    const res = await fetch(
      `${baseUrl}/api/purchases/${purchaseId}/communications/email-draft`,
    );
    assert.equal(res.status, 401);
  });
});
