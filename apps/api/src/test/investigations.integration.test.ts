import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { and, eq, inArray, sql } from "drizzle-orm";
import { SignJWT } from "jose";
import { auditLog } from "../db/schema/auditLog.js";
import { businessMemberships } from "../db/schema/businessMemberships.js";
import { businesses } from "../db/schema/businesses.js";
import { accountingPeriods, chartOfAccounts } from "../db/schema/chartOfAccounts.js";
import { journalEntries, journalEntryLines } from "../db/schema/journalEntries.js";
import { locations } from "../db/schema/locations.js";
import { lossPreventionAlertOccurrences, lossPreventionAlerts, lossPreventionRules } from "../db/schema/lossPreventionAlerts.js";
import { lossPreventionCaseAlerts, lossPreventionCaseAmounts, lossPreventionCaseEvidence, lossPreventionCaseRecords, lossPreventionCaseSources, lossPreventionCases } from "../db/schema/lossPreventionCases.js";
import { lossPreventionOutbox } from "../db/schema/lossPreventionOutbox.js";
import { managerApprovals, managerPins } from "../db/schema/managerApproval.js";
import { roles } from "../db/schema/roles.js";
import { salePayments } from "../db/schema/salePayments.js";
import { sales } from "../db/schema/sales.js";
import { stockCountSessions } from "../db/schema/stockCount.js";
import { users } from "../db/schema/users.js";
import { connectTestDb } from "./helpers/db.js";

test("investigation scope, concurrent review, evidence and financial reconciliation", { skip: process.env.INTEGRATION_TESTS !== "1" }, async (t) => {
  const verified = await connectTestDb();
  await verified.end();
  const actualFetch = globalThis.fetch;
  const liveStorage = process.env.PHASE8_LIVE_S3_ENDPOINT;
  if (liveStorage) {
    const endpoint = new URL(liveStorage);
    assert.equal(endpoint.protocol, "http:");
    assert.equal(endpoint.hostname, "127.0.0.1");
    assert.ok(endpoint.port && Number(endpoint.port) >= 1024);
  }
  if (!liveStorage) t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (!url.pathname.includes("/investigation-evidence/")) return actualFetch(input, init);
    assert.equal(init?.method, "HEAD");
    return new Response(null, { headers: { "content-length": "120", "content-type": "application/pdf", etag: '"test-etag"', "x-amz-version-id": "fixture-version" } });
  });
  const { env } = await import("../config/env.js");
  const priorStorage = { endpoint: env.s3Endpoint, key: env.s3AccessKeyId, secret: env.s3SecretAccessKey, bucket: env.s3BackupBucket };
  Object.assign(env, { ...(liveStorage && { s3Endpoint: liveStorage }), s3AccessKeyId: "test-only-key", s3SecretAccessKey: "test-only-secret",
    s3BackupBucket: "test-private-investigation-evidence" });
  const { db, pool } = await import("../db/schema/index.js");
  const service = await import("../modules/lossPrevention/investigation.service.js");
  const fileService = await import("../modules/lossPrevention/investigation.evidence.js");
  const { postJournalEntry, reverseEntry } = await import("../services/ledger.js");
  const { postStockCountLedgerEntry } = await import("../modules/landed-cost/landed-cost.ledger.js");
  const { setManagerPin, verifyPinAndMintApproval } = await import("../services/managerApproval.js");
  const run = randomUUID();
  const testBusinesses: number[] = [];
  let testUser: number | undefined;
  const now = new Date();
  const date = now.toISOString().slice(0, 10);

  try {
    assert.equal((await pool.query("SELECT current_database() AS name")).rows[0]?.name, "ezpos_test");
    const fixture = await db.transaction(async (tx) => {
      const [actor] = await tx.insert(users).values({ email: `${run}@example.test`, passwordHash: "fixture", fullName: "Test Investigator" }).returning();
      assert.ok(actor);
      const [tenant, foreignTenant] = await tx.insert(businesses).values([
        { name: "Investigation fixture", slug: run, createdByUserId: actor.id, ledgerActivatedAt: now },
        { name: "Other investigation tenant", slug: `${run}-other`, createdByUserId: actor.id },
      ]).returning();
      assert.ok(tenant && foreignTenant);
      const [outlet, foreignOutlet] = await tx.insert(locations).values([
        { name: "Home outlet", businessId: tenant.id }, { name: "Other outlet", businessId: tenant.id },
      ]).returning();
      assert.ok(outlet && foreignOutlet);
      return { actor, tenant, foreignTenant, outlet, foreignOutlet };
    });
    const { actor, tenant, foreignTenant, outlet, foreignOutlet } = fixture;
    testUser = actor.id;
    testBusinesses.push(tenant.id, foreignTenant.id);
    const [ownerRole] = await db.insert(roles).values({ businessId: tenant.id, slug: "owner", name: "Owner" }).returning();
    assert.ok(ownerRole);
    const [membership] = await db.insert(businessMemberships).values({ businessId: tenant.id, roleId: ownerRole.id, userId: actor.id }).returning();
    assert.ok(membership);
    const owner = { businessId: tenant.id, locationIds: null, actorId: actor.id, permissions: ["*"] };
    const otherTenant = { ...owner, businessId: foreignTenant.id };
    const otherLocation = { ...owner, locationIds: [foreignOutlet.id] };
    const ownLocation = { ...owner, locationIds: [outlet.id] };
    const viewOnly = { ...ownLocation, permissions: ["audit.view", "loss_prevention.case_view"] };
    const scopedEvidence = { ...viewOnly, permissions: [...viewOnly.permissions, "loss_prevention.case_evidence"] };
    const input = service.caseCreate.parse({ title: "Test investigation", description: "Unexpected cash loss", locationId: outlet.id,
      category: "refund_loss", incidentDate: date, potentialExposure: "120.50", preventedExposure: "10.00" });
    const primary = await service.createInvestigation(ownLocation, input);
    const secondary = await service.createInvestigation(owner, { ...input, title: "Second case", potentialExposure: null, preventedExposure: null });
    await service.createInvestigation(owner, { ...input, locationId: foreignOutlet.id, title: "The other outlet", potentialExposure: "999" });

    await assert.rejects(service.getInvestigation(otherTenant, primary.id), { name: "NotFoundError" });
    await assert.rejects(service.getInvestigation(otherLocation, primary.id), { name: "NotFoundError" });
    await assert.rejects(service.createInvestigation(otherLocation, input), { name: "ForbiddenError" });
    await assert.rejects(service.exportCaseReport(viewOnly, { page: 1 }), { name: "ForbiddenError" });
    assert.equal((await service.listInvestigations(otherLocation, { page: 1 })).rows.length, 1);
    assert.equal((await service.listInvestigations(otherTenant, { page: 1 })).rows.length, 0);

    const [rule] = await db.insert(lossPreventionRules).values({ businessId: tenant.id, locationId: outlet.id, ruleKey: "cash_variance",
      enabled: true, updatedBy: actor.id, settings: { threshold: 100, severity: "high", cooldownMinutes: 1_440, days: 7, minimumSamples: 1, includeApproved: true, notify: false } }).returning();
    assert.ok(rule);
    const [first, second] = await db.insert(lossPreventionAlerts).values(["a", "b"].map((fingerprint) => ({
      businessId: tenant.id, ruleId: rule.id, locationId: outlet.id, fingerprint, ruleRevision: 1,
      ruleSnapshot: { ...rule.settings, definitionVersion: 1, title: "Test rule", category: "Cash", unit: "BDT" as const, review: "Review cash", limitation: "Test fixture" },
      severity: 2, firstSeenAt: now, lastSeenAt: now,
    }))).returning();
    assert.ok(first && second);
    const imported = await Promise.all([
      service.attachCaseAlert(ownLocation, primary.id, { alertId: first.id, version: 1 }),
      service.attachCaseAlert(ownLocation, primary.id, { alertId: first.id, version: 1 }),
    ]);
    assert.equal(imported[0].id, imported[1].id);
    await assert.rejects(service.attachCaseAlert(ownLocation, secondary.id, { alertId: first.id, version: 1 }), { name: "ConflictsError" });
    const secondLink = await service.attachCaseAlert(ownLocation, primary.id, { alertId: second.id, version: imported[0].version });
    const [review, competing] = await Promise.allSettled([
      service.changeInvestigation(owner, primary.id, { action: "review", version: secondLink.version, reason: "Review sources" }),
      service.changeInvestigation(owner, primary.id, { action: "escalate", version: secondLink.version, reason: "Escalate evidence" }),
    ]);
    const fulfilled = [review, competing].filter((result) => result.status === "fulfilled");
    assert.equal(fulfilled.length, 1);
    for (const result of [review, competing]) if (result.status === "rejected") assert.equal(result.reason.code, "CASE_VERSION_CONFLICT");
    const reviewed = await service.getInvestigation(owner, primary.id);
    assert.equal((await db.select().from(lossPreventionCaseAlerts).where(eq(lossPreventionCaseAlerts.caseId, primary.id))).length, 2);
    assert.equal((await db.select().from(lossPreventionAlerts).where(eq(lossPreventionAlerts.id, first.id)))[0]?.status, "new");
    await assert.rejects(service.changeInvestigation({ ...owner, permissions: ["loss_prevention.case_view", "loss_prevention.case_manage"] },
      primary.id, { action: "close", outcome: "confirmed_fraud", reason: "Review decision", version: reviewed.version }), { name: "ForbiddenError" });

    const reservation = await fileService.reserveCaseFile(owner, primary.id, { fileName: "receipt.pdf", bytes: 120, contentType: "application/pdf" });
    assert.equal(reservation.headers["if-none-match"], "*");
    await assert.rejects(fileService.downloadCaseFile(owner, primary.id, reservation.id), { name: "NotFoundError" });
    const fileBytes = Buffer.from("%PDF-1.7\n".padEnd(120, " "));
    if (liveStorage) {
      const put = await actualFetch(reservation.uploadUrl, { method: "PUT", headers: reservation.headers, body: fileBytes });
      assert.equal(put.status, 200, await put.text());
      const unsigned = new URL(reservation.uploadUrl);
      unsigned.search = "";
      assert.equal((await actualFetch(unsigned)).status, 403);
      const duplicate = await actualFetch(reservation.uploadUrl, { method: "PUT", headers: reservation.headers, body: Buffer.alloc(120) });
      assert.equal(duplicate.status, 412, await duplicate.text());
    }
    await fileService.registerCaseFile(owner, primary.id, reservation.id);
    await assert.rejects(fileService.downloadCaseFile(viewOnly, primary.id, reservation.id), { name: "ForbiddenError" });
    await assert.rejects(fileService.downloadCaseFile(otherTenant, primary.id, reservation.id), { name: "NotFoundError" });
    await assert.rejects(fileService.downloadCaseFile(otherLocation, primary.id, reservation.id), { name: "NotFoundError" });
    await assert.rejects(fileService.downloadCaseFile(owner, secondary.id, reservation.id), { name: "NotFoundError" });
    const download = await fileService.downloadCaseFile(scopedEvidence, primary.id, reservation.id);
    assert.equal(download.expiresIn, 120);
    if (liveStorage) {
      const result = await actualFetch(download.downloadUrl);
      assert.equal(result.status, 200);
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), fileBytes);
      const unsigned = new URL(download.downloadUrl);
      unsigned.search = "";
      assert.equal((await actualFetch(unsigned)).status, 403);
      const [registered] = await db.select({ objectKey: lossPreventionCaseEvidence.objectKey }).from(lossPreventionCaseEvidence)
        .where(eq(lossPreventionCaseEvidence.id, reservation.id));
      assert.ok(registered);
      const { presignObjectUrl } = await import("../services/objectStorage.js");
      const expiring = presignObjectUrl("GET", registered.objectKey, 1, env.s3BackupBucket);
      await wait(2_100);
      assert.equal((await actualFetch(expiring)).status, 403);
      t.diagnostic("Live S3: signed upload, overwrite denial, signed HEAD registration, byte-exact download, anonymous denial and expired-link denial passed.");
    } else assert.equal(new URL(download.downloadUrl).searchParams.get("versionId"), "fixture-version");
    await fileService.withdrawCaseFile(owner, primary.id, reservation.id);
    await assert.rejects(fileService.downloadCaseFile(scopedEvidence, primary.id, reservation.id), { name: "NotFoundError" });
    assert.deepEqual(await fileService.listCaseFiles(scopedEvidence, primary.id), []);
    const publicDetail = await service.getInvestigationDetails(viewOnly, primary.id);
    assert.ok(publicDetail.audit.every((event) => !event.action.includes("evidence_")));
    const privateDetail = await service.getInvestigationDetails(owner, primary.id);
    assert.ok(privateDetail.audit.some((event) => event.action.endsWith("evidence_download_issued")));

    const [sale, offsite] = await db.insert(sales).values([outlet, foreignOutlet].map(({ id }) => ({ businessId: tenant.id,
      locationId: id, cashierUserId: actor.id, finalTotal: 100, invoiceNumber: `${run}-${id}` }))).returning();
    assert.ok(sale && offsite);
    await assert.rejects(service.attachCaseSource(owner, primary.id, { version: reviewed.version, sourceType: "sale", sourceId: offsite.id }), { name: "NotFoundError" });
    const [receipt, receiptAdjusted] = await db.insert(salePayments).values([40, 10].map((amount) => ({
      businessId: tenant.id, saleId: sale.id, paymentMethod: "cash", amount,
    }))).returning();
    assert.ok(receipt && receiptAdjusted);
    await db.insert(chartOfAccounts).values([
      { businessId: tenant.id, code: "1010", name: "Till", type: "asset", normalBalance: "debit", isCash: true },
      { businessId: tenant.id, code: "1020", name: "Receivable", type: "asset", normalBalance: "debit" },
    ]);
    const [posted, postedAdjusted] = await db.transaction(async (tx) => {
      const entries = [];
      for (const payment of [receipt, receiptAdjusted]) {
        const { entry } = await postJournalEntry(tx, { businessId: tenant.id, entryDate: date, sourceType: "sale_due_collection",
          sourceId: payment.id, actorUserId: actor.id, lines: [{ accountCode: "1010", debit: payment.amount, locationId: outlet.id },
            { accountCode: "1020", credit: payment.amount, locationId: outlet.id }] });
        entries.push(entry);
      }
      return entries;
    });
    assert.ok(posted && postedAdjusted);
    const saleLink = await service.attachCaseSource(owner, primary.id, { version: reviewed.version, sourceType: "sale", sourceId: sale.id });
    await assert.rejects(service.viewCaseReceipt(viewOnly, primary.id, saleLink.id), { name: "ForbiddenError" });
    assert.equal((await service.viewCaseReceipt(owner, primary.id, saleLink.id)).invoiceNumber, sale.invoiceNumber);
    const firstPaymentLink = await service.attachCaseSource(owner, primary.id, { version: saleLink.version, sourceType: "sale_payment", sourceId: receipt.id });
    const secondPaymentLink = await service.attachCaseSource(owner, primary.id, { version: firstPaymentLink.version, sourceType: "sale_payment", sourceId: receiptAdjusted.id });
    assert.deepEqual((await service.listCaseLinks(scopedEvidence, primary.id)).sources, []);
    assert.equal((await service.listCaseLinks(owner, primary.id)).sources.find((source) => source.id === firstPaymentLink.id)?.journal?.id, posted.id);

    await setManagerPin(tenant.id, actor.id, "348029");
    async function approve(operation: (token?: string) => Promise<unknown>) {
      let challenge: { reviewKey: string; locationId: number | null } | undefined;
      await assert.rejects(operation(), (error: unknown) => {
        const forbidden = error as { code?: string; details: { reviewKey: string; locationId: number | null } };
        assert.equal(forbidden.code, "FINANCIAL_APPROVAL_REQUIRED");
        challenge = { reviewKey: forbidden.details.reviewKey, locationId: forbidden.details.locationId };
        return true;
      });
      assert.ok(challenge);
      const verifiedPin = await verifyPinAndMintApproval(tenant.id, actor.id, { pin: "348029", opType: "loss_prevention.case_decision",
        hasRequiredPermission: true, allowedLocationIds: null, locationId: outlet.id, payload: challenge });
      return verifiedPin.token;
    }

    const request = { kind: "confirmed_loss" as const, version: secondPaymentLink.version, sourceLinkId: saleLink.id,
      amount: "100.00", effectiveDate: date, reason: "Confirmed loss after review of original sale", idempotencyKey: randomUUID() };
    const fraudApproval = await approve((approvalToken) => service.recordCaseAmount(owner, primary.id, { ...request, approvalToken }));
    await assert.rejects(service.recordCaseAmount(owner, primary.id, { ...request, amount: "99.00", approvalToken: fraudApproval }), { name: "ForbiddenError" });
    await db.update(businessMemberships).set({ status: "suspended" }).where(eq(businessMemberships.id, membership.id));
    await assert.rejects(service.recordCaseAmount(owner, primary.id, { ...request, approvalToken: fraudApproval }), /permission is no longer active/);
    assert.equal((await service.getInvestigation(owner, primary.id)).version, request.version);
    await db.update(businessMemberships).set({ status: "active" }).where(eq(businessMemberships.id, membership.id));
    const loss = await service.recordCaseAmount(owner, primary.id, { ...request, approvalToken: fraudApproval });
    assert.equal((await service.recordCaseAmount(owner, primary.id, { ...request, approvalToken: fraudApproval })).id, loss.id);

    async function recover(version: number, sourceLinkId: number, amount: string) {
      const input = { kind: "recovery" as const, version, sourceLinkId, amount, effectiveDate: date, reason: "Confirmed receipt matches recovered money", idempotencyKey: randomUUID() };
      const approvalToken = await approve((token) => service.recordCaseAmount(owner, primary.id, { ...input, approvalToken: token }));
      return service.recordCaseAmount(owner, primary.id, { ...input, approvalToken });
    }
    const recovery = await recover(loss.version, firstPaymentLink.id, "40.00");
    const adjustment = await recover(recovery.version, secondPaymentLink.id, "10.00");
    const filters = { from: date, to: date, page: 1, category: "refund_loss" as const };
    const report = await service.listInvestigations(ownLocation, filters);
    assert.deepEqual(report.summary, { incidents: 2, potentialExposure: "120.50", preventedExposure: "10.00", confirmedLoss: "100.00", recovered: "50.00", netConfirmedLoss: "50.00" });
    const journalsBefore = await db.select().from(journalEntries).where(eq(journalEntries.businessId, tenant.id));
    assert.equal(journalsBefore.length, 2);

    const reverse = { kind: "reversal" as const, version: adjustment.version, originalAmountId: recovery.id, effectiveDate: date,
      reason: "Recovery was attributed to this case in error", idempotencyKey: randomUUID() };
    const reversalToken = await approve((approvalToken) => service.recordCaseAmount(owner, primary.id, { ...reverse, approvalToken }));
    const reversal = await service.recordCaseAmount(owner, primary.id, { ...reverse, approvalToken: reversalToken });
    assert.equal((await service.listInvestigations(ownLocation, filters)).summary?.netConfirmedLoss, "90.00");
    assert.equal((await db.select().from(journalEntries).where(eq(journalEntries.businessId, tenant.id))).length, 2);
    await db.transaction((tx) => reverseEntry(tx, { businessId: tenant.id, entryId: postedAdjusted.id, reason: "Test original journal reversal", actorUserId: actor.id }));
    assert.equal((await service.listInvestigations(ownLocation, filters)).summary?.netConfirmedLoss, "100.00");
    const entries = await db.select().from(journalEntries).where(eq(journalEntries.businessId, tenant.id));
    assert.equal(entries.length, 3);
    assert.equal(entries.find((entry) => entry.id === postedAdjusted.id)?.status, "reversed");
    assert.ok(entries.find((entry) => entry.reversalOfEntryId === postedAdjusted.id));
    const balances = await db.select({ debit: sql<string>`sum(${journalEntryLines.debit})::text`, credit: sql<string>`sum(${journalEntryLines.credit})::text` })
      .from(journalEntryLines).where(eq(journalEntryLines.businessId, tenant.id)).groupBy(journalEntryLines.entryId);
    assert.ok(balances.every(({ debit, credit }) => debit === credit));

    const decision = { action: "close" as const, version: reversal.version, outcome: "confirmed_fraud" as const, reason: "Human reviewer confirmed the evidence" };
    const decisionToken = await approve((approvalToken) => service.changeInvestigation(owner, primary.id, { ...decision, approvalToken }));
    const closed = await service.changeInvestigation(owner, primary.id, { ...decision, approvalToken: decisionToken });
    assert.equal(closed.outcome, "confirmed_fraud");
    assert.equal((await service.listInvestigations(ownLocation, { ...filters, outcome: "confirmed_fraud" })).rows.length, 1);
    assert.equal((await service.exportCaseReport(owner, { ...filters, outcome: "confirmed_fraud" })).length, 1);
    assert.equal((await db.select().from(journalEntries).where(eq(journalEntries.businessId, tenant.id))).length, 3);

    const { entry: manualReceipt } = await db.transaction((tx) => postJournalEntry(tx, { businessId: tenant.id, entryDate: date,
      memo: "Recovered cash fixture", actorUserId: actor.id, lines: [{ accountCode: "1010", debit: 8, locationId: outlet.id },
        { accountCode: "1020", credit: 8, locationId: outlet.id }] }));
    const [manualAudit] = await db.select({ id: auditLog.id }).from(auditLog).where(and(eq(auditLog.businessId, tenant.id),
      eq(auditLog.action, "finance.journal.posted"), eq(auditLog.entityType, "journal_entry"), eq(auditLog.entityId, manualReceipt.id)));
    assert.ok(manualAudit);
    const journalLink = await service.attachCaseSource(owner, primary.id, { version: closed.version, sourceType: "transaction_audit", sourceId: manualAudit.id });
    assert.equal((await service.listCaseLinks(owner, primary.id)).sources.find((source) => source.id === journalLink.id)?.cashRecovery, true);
    await recover(journalLink.version, journalLink.id, "8.00");
    assert.equal((await service.listInvestigations(ownLocation, filters)).summary?.netConfirmedLoss, "92.00");
    assert.equal((await db.select().from(journalEntries).where(eq(journalEntries.businessId, tenant.id))).length, 4);

    const [stock] = await db.insert(stockCountSessions).values({ businessId: tenant.id, locationId: outlet.id, status: "completed",
      createdByUserId: actor.id, approvedByUserId: actor.id, completedAt: now }).returning();
    assert.ok(stock);
    await db.insert(auditLog).values({ businessId: tenant.id, locationId: outlet.id, actorUserId: actor.id, action: "stock_count.approved",
      entityId: stock.id, entityType: "stock_count_session", metadata: { variances: [{ shortageCost: 125.25 }, { shortageCost: 24.75, increaseCost: 10 }] } });
    await db.insert(chartOfAccounts).values([
      { businessId: tenant.id, code: "5070", name: "Shrinkage", type: "expense", normalBalance: "debit" },
      { businessId: tenant.id, code: "1050", name: "Inventory", type: "asset", normalBalance: "debit" },
    ]);
    await db.transaction((tx) => postStockCountLedgerEntry(tx, { businessId: tenant.id, sessionId: stock.id,
      shrinkageValue: 150, increaseValue: 10, locationId: outlet.id, actorUserId: actor.id }));
    const stockCase = await service.createInvestigation(owner, { ...input, category: "inventory_shrinkage" });
    const stockReview = await service.changeInvestigation(owner, stockCase.id, { action: "review", version: stockCase.version, reason: "Review stock count" });
    const stockLink = await service.attachCaseSource(owner, stockCase.id, { version: stockReview.version, sourceType: "stock_count", sourceId: stock.id });
    const stockRequest = { kind: "confirmed_loss" as const, version: stockLink.version, sourceLinkId: stockLink.id,
      amount: "150.00", effectiveDate: date, reason: "Case uses gross landed-cost shortage", idempotencyKey: randomUUID() };
    await assert.rejects(service.recordCaseAmount(owner, stockCase.id, { ...stockRequest, amount: "140.00" }), { name: "BadRequestError" });
    const stockToken = await approve((approvalToken) => service.recordCaseAmount(owner, stockCase.id, { ...stockRequest, approvalToken }));
    await service.recordCaseAmount(owner, stockCase.id, { ...stockRequest, approvalToken: stockToken });
    const stockReport = await service.listInvestigations(owner, { ...filters, category: "inventory_shrinkage" });
    assert.equal(stockReport.summary?.confirmedLoss, "150.00");
    const stockJournal = await db.select({ debit: sql<string>`sum(${journalEntryLines.debit})::text` }).from(journalEntries)
      .innerJoin(journalEntryLines, eq(journalEntryLines.entryId, journalEntries.id)).where(and(eq(journalEntries.businessId, tenant.id),
        eq(journalEntries.sourceType, "stock_count"), eq(journalEntries.sourceId, stock.id))).groupBy(journalEntries.id);
    assert.deepEqual(stockJournal, [{ debit: "140.00" }]);
    const [removal] = await db.insert(auditLog).values({ businessId: tenant.id, locationId: outlet.id, actorUserId: actor.id,
      action: "stock.adjusted", entityType: "product_variant", metadata: { removedCost: 25.75 } }).returning({ id: auditLog.id });
    assert.ok(removal);
    const damageCase = await service.createInvestigation(owner, { ...input, category: "damage" });
    const damageReview = await service.changeInvestigation(owner, damageCase.id, { action: "review", version: damageCase.version, reason: "Review recorded removal" });
    const damageLink = await service.attachCaseSource(owner, damageCase.id, { version: damageReview.version, sourceType: "transaction_audit", sourceId: removal.id });
    const damageRequest = { ...stockRequest, version: damageLink.version, sourceLinkId: damageLink.id, amount: "25.75", idempotencyKey: randomUUID() };
    const damageToken = await approve((approvalToken) => service.recordCaseAmount(owner, damageCase.id, { ...damageRequest, approvalToken }));
    await service.recordCaseAmount(owner, damageCase.id, { ...damageRequest, approvalToken: damageToken });
    assert.equal((await service.listInvestigations(owner, { ...filters, category: "damage" })).summary?.confirmedLoss, "25.75");

    const { businessScopeCondition, TABLE_SPECS } = await import("../modules/backups/backupModules.js");
    const auditScope = businessScopeCondition(TABLE_SPECS.audit_log!, tenant.id);
    const exportRows = await db.select({ entity: auditLog.entityType }).from(auditLog).where(auditScope);
    assert.ok(exportRows.length > 0 && exportRows.every((event) => event.entity !== "loss_prevention_case"));

    const { startTestServer } = await import("./helpers/server.js");
    const server = startTestServer();
    try {
      const endpoint = `${server.baseUrl}/api/loss-prevention/cases/${primary.id}`;
      async function authorizedCaseRequest(businessId: number) {
        const bearer = await new SignJWT({ typ: "access" }).setProtectedHeader({ alg: "HS256" }).setSubject(String(actor.id))
          .setIssuedAt().setExpirationTime("5m").sign(new TextEncoder().encode(env.jwtSecret));
        return actualFetch(endpoint, { headers: { Authorization: `Bearer ${bearer}`, "X-Business-Id": String(businessId) } });
      }
      assert.equal((await actualFetch(endpoint)).status, 401);
      assert.equal((await authorizedCaseRequest(foreignTenant.id)).status, 403);
      const response = await authorizedCaseRequest(tenant.id);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal((await response.json() as { data: { outcome: string } }).data.outcome, "confirmed_fraud");
    } finally {
      await server.close();
    }

    if (process.env.PHASE8_BENCHMARK === "1") {
      const { claimAuditEvents, completeAuditEventInTx, retryAuditEvent } = await import("../services/lossPreventionOutbox.js");
      const { evaluateDetectionForBusiness } = await import("../modules/lossPrevention/detection.worker.js");
      const [probe] = await db.insert(auditLog).values({ businessId: tenant.id, action: "phase8.lease_fixture", entityType: "test" }).returning({ id: auditLog.id });
      assert.ok(probe);
      const [job] = await db.insert(lossPreventionOutbox).values({ businessId: tenant.id, auditEventId: probe.id }).returning({ id: lossPreventionOutbox.id });
      assert.ok(job);
      const concurrentClaims = await Promise.all([claimAuditEvents(tenant.id, 1, "phase8.lease_fixture"), claimAuditEvents(tenant.id, 1, "phase8.lease_fixture")]);
      assert.equal(concurrentClaims.flat().length, 1);
      const firstClaim = concurrentClaims.flat()[0]!;
      assert.equal(await retryAuditEvent(firstClaim), true);
      assert.equal((await claimAuditEvents(tenant.id, 1, "phase8.lease_fixture")).length, 0);
      await db.update(lossPreventionOutbox).set({ nextAttemptAt: new Date(0) }).where(eq(lossPreventionOutbox.id, job.id));
      const [secondClaim] = await claimAuditEvents(tenant.id, 1, "phase8.lease_fixture");
      assert.equal(secondClaim?.attemptCount, 2);
      assert.ok(secondClaim);
      await assert.rejects(db.transaction(async (tx) => {
        await tx.update(lossPreventionCases).set({ title: "Stale worker result" }).where(eq(lossPreventionCases.id, primary.id));
        await completeAuditEventInTx(tx, firstClaim);
      }), /claim expired or was reassigned/);
      assert.equal((await service.getInvestigation(owner, primary.id)).title, primary.title);
      await db.transaction((tx) => completeAuditEventInTx(tx, secondClaim));

      const seeded = await db.insert(lossPreventionCases).values(Array.from({ length: 600 }, (_, i) => ({
        businessId: tenant.id, locationId: i % 2 ? outlet.id : foreignOutlet.id, createdBy: actor.id, title: `Benchmark case ${i}`,
        description: "Synthetic workload", incidentDate: date, category: i % 3 ? "refund_loss" as const : "cash_shortage" as const,
        potentialExposure: "42.25",
      }))).returning({ id: lossPreventionCases.id });
      const evidenceCount = 1200;
      for (let chunk = 0; chunk < evidenceCount; chunk += 200) {
        await db.insert(lossPreventionCaseEvidence).values(Array.from({ length: 200 }, (_, offset) => {
          const i = chunk + offset;
          return { businessId: tenant.id, caseId: seeded[i % seeded.length]!.id, objectKey: `phase8-fixture/${run}/${i}`, fileName: "fixture.pdf",
            bytes: 120, contentType: "application/pdf", issuedBy: actor.id, expiresAt: new Date(Date.now() + 60_000), registeredAt: new Date() };
        }));
      }
      await db.insert(lossPreventionRules).values({ businessId: tenant.id, locationId: outlet.id, ruleKey: "manual_discount", enabled: true,
        effectiveAt: new Date(Date.now() - 60_000), updatedBy: actor.id,
        settings: { ...rule.settings, threshold: 100, notify: false } });
      const eventCount = 400;
      const events = await db.insert(auditLog).values(Array.from({ length: eventCount }, (_, i) => ({
        businessId: tenant.id, locationId: outlet.id, actorUserId: actor.id, entityType: "sale", entityId: i + 1, action: "sale.create",
        metadata: { manualItemDiscount: i % 4 === 0 ? 150 : 20, manualCartDiscount: 0 },
      }))).returning({ id: auditLog.id });
      await db.insert(lossPreventionOutbox).values(events.map((event) => ({ businessId: tenant.id, auditEventId: event.id })));

      async function timed(samples: number, operation: () => Promise<unknown>) {
        const results = [];
        for (let i = 0; i < samples; i++) {
          const start = performance.now();
          await operation();
          results.push(performance.now() - start);
        }
        const sorted = results.toSorted((a, b) => a - b);
        return { n: samples, p50Ms: Number(sorted[Math.ceil(samples / 2) - 1]!.toFixed(2)), p95Ms: Number(sorted[Math.ceil(samples * 0.95) - 1]!.toFixed(2)),
          totalMs: Number(results.reduce((total, value) => total + value, 0).toFixed(2)) };
      }
      const worker = await timed(8, () => evaluateDetectionForBusiness(tenant.id));
      const [completion] = await db.select({ completed: sql<number>`count(*) filter (where ${lossPreventionOutbox.status} = 'completed')::int` })
        .from(lossPreventionOutbox).where(and(eq(lossPreventionOutbox.businessId, tenant.id), inArray(lossPreventionOutbox.auditEventId, events.map((event) => event.id))));
      assert.equal(completion?.completed, eventCount);
      const [matches] = await db.select({ count: sql<number>`count(*)::int` }).from(lossPreventionAlertOccurrences)
        .where(eq(lossPreventionAlertOccurrences.businessId, tenant.id));
      assert.equal(matches?.count, 100);
      const benchmark = { cases: seeded.length, files: evidenceCount, eventCount, matches: matches?.count, worker,
        dashboard: await timed(35, () => service.listInvestigations(ownLocation, filters)),
        detail: await timed(35, () => service.getInvestigationDetails(owner, primary.id)),
        evidence: await timed(35, () => fileService.listCaseFiles(owner, seeded[0]!.id)),
      };
      t.diagnostic(`Phase 8 benchmark ${JSON.stringify(benchmark)}`);
      t.diagnostic("Concurrent claims, retry delay, stale-token rollback and final completion verified.");
    }
  } finally {
    Object.assign(env, { s3Endpoint: priorStorage.endpoint, s3AccessKeyId: priorStorage.key, s3SecretAccessKey: priorStorage.secret, s3BackupBucket: priorStorage.bucket });
    try {
      if (testBusinesses.length) await db.transaction(async (tx) => {
        await tx.delete(lossPreventionCaseAmounts).where(inArray(lossPreventionCaseAmounts.businessId, testBusinesses));
        await tx.delete(lossPreventionCaseRecords).where(inArray(lossPreventionCaseRecords.businessId, testBusinesses));
        await tx.delete(lossPreventionCaseEvidence).where(inArray(lossPreventionCaseEvidence.businessId, testBusinesses));
        await tx.delete(lossPreventionCaseSources).where(inArray(lossPreventionCaseSources.businessId, testBusinesses));
        await tx.delete(lossPreventionCaseAlerts).where(inArray(lossPreventionCaseAlerts.businessId, testBusinesses));
        await tx.delete(lossPreventionCases).where(inArray(lossPreventionCases.businessId, testBusinesses));
        await tx.delete(lossPreventionAlertOccurrences).where(inArray(lossPreventionAlertOccurrences.businessId, testBusinesses));
        await tx.delete(lossPreventionAlerts).where(inArray(lossPreventionAlerts.businessId, testBusinesses));
        await tx.delete(lossPreventionRules).where(inArray(lossPreventionRules.businessId, testBusinesses));
        await tx.delete(journalEntryLines).where(inArray(journalEntryLines.businessId, testBusinesses));
        await tx.delete(journalEntries).where(inArray(journalEntries.businessId, testBusinesses));
        await tx.delete(chartOfAccounts).where(inArray(chartOfAccounts.businessId, testBusinesses));
        await tx.delete(accountingPeriods).where(inArray(accountingPeriods.businessId, testBusinesses));
        await tx.delete(salePayments).where(inArray(salePayments.businessId, testBusinesses));
        await tx.delete(sales).where(inArray(sales.businessId, testBusinesses));
        await tx.delete(stockCountSessions).where(inArray(stockCountSessions.businessId, testBusinesses));
        await tx.delete(lossPreventionOutbox).where(inArray(lossPreventionOutbox.businessId, testBusinesses));
        await tx.delete(managerApprovals).where(inArray(managerApprovals.businessId, testBusinesses));
        await tx.delete(managerPins).where(inArray(managerPins.businessId, testBusinesses));
        await tx.delete(locations).where(inArray(locations.businessId, testBusinesses));
        await tx.delete(businessMemberships).where(inArray(businessMemberships.businessId, testBusinesses));
        await tx.delete(roles).where(inArray(roles.businessId, testBusinesses));
        // Retain the synthetic append-only audit trail and its attribution.
        await tx.update(businesses).set({ status: "inactive" }).where(and(inArray(businesses.id, testBusinesses), inArray(businesses.slug, [run, `${run}-other`])));
        if (testUser !== undefined) await tx.update(users).set({ isActive: false }).where(and(eq(users.id, testUser), eq(users.email, `${run}@example.test`)));
      });
    } finally {
      await pool.end();
    }
  }
});
