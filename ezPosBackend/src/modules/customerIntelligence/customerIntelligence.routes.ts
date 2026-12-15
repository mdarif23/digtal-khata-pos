import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireFeature } from "../../middleware/entitlements.js";
import { getAssignedLocationScope, getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { callerHasPermission, requirePermission } from "../../middleware/permissions.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { getLoyaltyOverview } from "../../services/loyalty.js";
import { recordAuditInTx } from "../../services/audit.js";
import { businessLocalDate } from "../../utils/money.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { setCustomerConsent } from "../customers/customers.service.js";
import { parseUnsubscribeToken, saveContactPreference, scheduleCampaign } from "./customerCampaignDispatch.js";
import { acquisitionSources, getAcquisitionReport, issueReferralCode, recordAcquisition, recordAcquisitionSpend } from "./customerAcquisition.js";
import { toCsv } from "../exports/exports.service.js";
import { getCustomerCreditSummary, getCustomerStoreCredit } from "../customers/customers.service.js";
import { buildDashboard, getDashboard, getProfileCustomer, loadPurchases, summarizeLoyaltyParticipation, type AnalyticsScope } from "./customerAnalytics.js";
import { addDays, summarizePurchases } from "./customerMetrics.js";
import { evaluateSavedPredictions, savePrediction } from "./customerPredictions.js";
import { getActivity, getPaymentEvidence } from "./customerActivity.js";
import { changeIdentityLink, changeWooIdentityLink, findContactMatches, getDirectoryQuality, listWooIdentityLinks, reviewIdentity } from "./customerIdentity.js";
import { assignOfferAudience, listDraftOffers } from "./customerOffers.js";
import { getBasketPairs, getBuyAgain, getMatchingBundles } from "./customerProducts.js";
import { changeCampaign, createCampaign, getCampaignPerformance, listCampaigns, previewCampaign, listManualRecipients, prepareManualMessage } from "./customerEngagement.js";

const router = express.Router();
const base = [requireAuth, requireBusinessContext(), requireLocationAccess(), requireFeature("advancedReports")] as const;
const read = [...base, requirePermission("customers.view"), requirePermission("reports.sales.view")] as const;
const identity = [...read, requirePermission("customers.intelligence.manage_identity")] as const;
const campaigns = [...read, requirePermission("customers.intelligence.campaigns")] as const;
const canSeeProfit = (req: Request) => callerHasPermission(req, "reports.profit.view");
const root = "/api/customer-intelligence";
router.use(root, (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const idSchema = z.coerce.number().int().min(1).max(2147483647);
const numberFilter = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const segment = z.enum(["Champion", "Repeat", "At risk", "New / one-time"]);
const filters = z.object({
  minPurchases: numberFilter(1, 25000).optional(),
  maxRecency: numberFilter(0, 36500).optional(),
  minNetSales: numberFilter(0, 1e13).optional(),
  segment: segment.optional(),
}).strict();

const querySchema = filters.extend({
  scope: z.enum(["location", "assigned"]).default("location"),
  channel: z.enum(["pos", "offline", "custom_storefront", "woocommerce"]).optional(),
  periodDays: numberFilter(7, 365).default(30),
  inactivityDays: numberFilter(7, 730).default(90),
  offset: numberFilter(0, 100000).default(0),
  sort: z.enum(["netSales", "grossProfit", "purchases", "recency"]).default("netSales"),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestError("Check the customer intelligence parameters.");
  return result.data;
}

async function scopeFor(req: Request, query: Pick<z.output<typeof querySchema>, "scope" | "channel">): Promise<AnalyticsScope> {
  const businessId = getBusinessId(req);
  const timezone = await getBusinessTimezone(db, businessId);
  return {
    businessId, timezone, asOf: businessLocalDate(new Date(), timezone), channel: query.channel,
    locationIds: query.scope === "assigned" ? await getAssignedLocationScope(req) : [getLocationId(req)],
  };
}

router.get(root + "/dashboard", ...read, async (req, res) => {
  const { scope: selection, channel, periodDays, inactivityDays, offset, sort, ...criteria } = parse(querySchema, req.query);
  if (sort === "grossProfit" && !canSeeProfit(req)) throw new ForbiddenError("Profit reporting permission required.");
  const scope = await scopeFor(req, { scope: selection, channel });
  const { selected, ...dashboard } = await getDashboard(scope, canSeeProfit(req), periodDays, inactivityDays, criteria);
  const sorted = [...selected].sort((a, b) => sort === "recency"
    ? (a.recency ?? Infinity) - (b.recency ?? Infinity) || a.id - b.id
    : (b[sort] ?? -Infinity) - (a[sort] ?? -Infinity) || a.id - b.id);
  const page = sorted.slice(offset, offset + 50);
  const ids = page.map(({ id }) => id);
  const names = await db.execute<{ id: number; name: string }>(sql`
    SELECT id, name FROM customers WHERE business_id=${scope.businessId}
      AND id IN (SELECT value::int FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
  `);
  const loyalty = callerHasPermission(req, "loyalty.view")
    ? await summarizeLoyaltyParticipation(scope.businessId, selected) : null;
  const nameById = new Map(names.rows.map(({ id, name }) => [id, name]));
  const [business] = (await db.execute<{ currency: string }>(sql`SELECT currency FROM businesses WHERE id=${scope.businessId}`)).rows;
  res.json({ data: { ...dashboard, currency: business?.currency, asOf: scope.asOf, totalCustomers: selected.length, loyalty,
    customers: page.map((customer) => ({ ...customer, name: nameById.get(customer.id) ?? "Customer" })),
  } });
});

router.get(root + "/export", ...read, requireFeature("exports"), requirePermission("customers.view_ledger"), async (req, res) => {
  const { scope: selection, channel, periodDays, inactivityDays, offset: _offset, sort: _sort, ...criteria } = parse(querySchema, req.query);
  const scope = await scopeFor(req, { scope: selection, channel });
  const profit = canSeeProfit(req);
  const { selected } = await buildDashboard(scope, profit, periodDays, inactivityDays, criteria);
  const file = toCsv("customer-intelligence", [
    "Customer ID", "Segment", "Recency (days)", "Purchases", "Lifetime net sales", "Selected-period net sales", "R", "F", "M",
    ...(profit ? ["Lifetime gross profit"] : []),
  ], selected.map((row) => [
    row.id, row.segment, row.recency, row.purchases, row.netSales / 100, row.period.netSales / 100, ...row.rfm,
    ...(profit ? [row.grossProfit === null ? null : row.grossProfit / 100] : []),
  ]));
  await recordAuditInTx(db, {
    businessId: scope.businessId, locationId: getLocationId(req), actorUserId: req.user!.id,
    action: "data.exported", entityType: "customer_intelligence", metadata: { rows: selected.length, format: "csv", scope: selection },
  });
  res.type(file.contentType).attachment(file.filename).send(file.body);
});

router.get(root + "/profiles/:id", ...read, async (req, res) => {
  const id = parse(idSchema, req.params.id);
  const query = parse(querySchema, req.query);
  const scope = await scopeFor(req, query);
  const businessId = scope.businessId;
  const customer = await getProfileCustomer(businessId, id);
  const purchases = await loadPurchases(scope, customer.canonicalId, canSeeProfit(req));
  const age = scope.asOf;
  const stats = summarizePurchases(purchases, age, query.inactivityDays);
  const windows = [7, 30, 90, 365].map((days) => ({
    days, ...summarizePurchases(purchases.filter(({ day }) => day >= addDays(age, 1 - days)), age, query.inactivityDays),
  }));
  const byChannel = [...new Set(purchases.map(({ channel }) => channel))].map((channel) => ({
    channel, ...summarizePurchases(purchases.filter((sale) => sale.channel === channel), age, query.inactivityDays),
  }));
  const [business] = (await db.execute<{ currency: string }>(sql`SELECT currency FROM businesses WHERE id=${businessId}`)).rows;
  const verifiedOwner = req.membership?.permissions.includes("*") ?? false;
  const ledgerAccess = verifiedOwner && callerHasPermission(req, "customers.view_ledger");
  const locationId = getLocationId(req);
  const [loyalty, credit, storeCredit, requests, warranties, feedback, activity, paymentEvidence] = await Promise.all([
    verifiedOwner && callerHasPermission(req, "loyalty.view") ? getLoyaltyOverview(businessId, id) : null,
    ledgerAccess ? getCustomerCreditSummary(businessId, id) : null,
    ledgerAccess ? getCustomerStoreCredit(businessId, id) : null,
    callerHasPermission(req, "demand.view") ? db.execute(sql`
      SELECT r.id, d.name, r.interest_status AS status, r.created_at AS "createdAt"
      FROM product_demand_requests r JOIN product_demands d ON d.id=r.demand_id AND d.business_id=r.business_id
      WHERE r.business_id=${businessId} AND r.customer_id=${id} AND r.location_id=${locationId}
      ORDER BY r.id DESC LIMIT 20
    `).then(({ rows }) => rows) : null,
    callerHasPermission(req, "warranty.view") ? db.execute(sql`
      SELECT id, status, expiry_date::text AS "expiryDate", created_at AS "createdAt"
      FROM customer_warranties WHERE business_id=${businessId} AND customer_id=${id} AND location_id=${locationId}
      ORDER BY id DESC LIMIT 20
    `).then(({ rows }) => rows) : null,
    callerHasPermission(req, "customers.intelligence.feedback") ? db.execute(sql`
      SELECT id, category, rating, note, status, created_at AS "createdAt" FROM crm_feedback
      WHERE business_id=${businessId} AND customer_id=${id} AND location_id=${locationId}
      ORDER BY id DESC LIMIT 20
    `).then(({ rows }) => rows) : null,
    getActivity(businessId, locationId, customer.canonicalId),
    callerHasPermission(req, "customers.view_ledger")
      ? getPaymentEvidence(businessId, locationId, id, scope.timezone, scope.asOf) : null,
  ]);
  const [products, predictions] = await Promise.all([
    getBuyAgain(businessId, locationId, age, customer.canonicalId),
    scope.channel ? [] : evaluateSavedPredictions(scope, locationId, customer.canonicalId, purchases),
  ]);
  res.json({ data: {
    customer, stats, windows, byChannel, currency: business?.currency, loyalty, credit, storeCredit,
    requests, warranties, feedback, activity, paymentEvidence, products, predictions, totalHistory: purchases.length, history: purchases.slice(query.offset, query.offset + 50),
  } });
});

router.post(root + "/profiles/:id/predictions", ...read, requireFullAccess, requirePermission("customers.intelligence.segments"), async (req, res) => {
  const scope = await scopeFor(req, { scope: "location" });
  const customer = await getProfileCustomer(scope.businessId, parse(idSchema, req.params.id));
  await savePrediction(scope, getLocationId(req), customer.canonicalId);
  res.status(204).end();
});

router.get(root + "/pos/:id", ...base, requirePermission("customers.view"), requirePermission("pos.view"), async (req, res) => {
  const id = parse(idSchema, req.params.id);
  const scope = await scopeFor(req, { scope: "location" });
  const customer = await getProfileCustomer(scope.businessId, id);
  res.json({ data: await getBuyAgain(scope.businessId, getLocationId(req), scope.asOf, customer.canonicalId) });
});

router.get(root + "/pos/:id/bundles", ...base, requirePermission("customers.view"), requirePermission("pos.view"), async (req, res) => {
  const scope = await scopeFor(req, { scope: "location" });
  const customer = await getProfileCustomer(scope.businessId, parse(idSchema, req.params.id));
  res.json({ data: await getMatchingBundles(scope.businessId, getLocationId(req), scope.asOf, customer.canonicalId) });
});

router.get(root + "/baskets", ...read, async (req, res) => {
  const scope = await scopeFor(req, { scope: "location" });
  res.json({ data: await getBasketPairs(scope.businessId, getLocationId(req), scope.asOf) });
});

router.get(root + "/segments", ...read, async (req, res) => {
  const { rows } = await db.execute(sql`
    SELECT id, name, filters FROM crm_segments WHERE business_id=${getBusinessId(req)} ORDER BY name LIMIT 100
  `);
  res.json({ data: rows });
});

router.post(root + "/segments", ...read, requireFullAccess, requirePermission("customers.intelligence.segments"), async (req, res) => {
  const data = parse(z.object({ name: z.string().trim().min(1).max(100), filters }).strict(), req.body);
  const businessId = getBusinessId(req);
  const result = await db.transaction(async (tx) => {
    const created = await tx.execute<{ id: number }>(sql`
      INSERT INTO crm_segments (business_id, name, filters) VALUES (${businessId}, ${data.name}, ${JSON.stringify(data.filters)}::jsonb)
      ON CONFLICT (business_id, name) DO UPDATE SET filters=excluded.filters RETURNING id
    `);
    const id = created.rows[0]!.id;
    await recordAuditInTx(tx, { businessId, actorUserId: req.user!.id, action: "customer.segment_saved", entityType: "crm_segment", entityId: id });
    return id;
  });
  res.status(201).json({ data: { id: result } });
});

function requireBusinessWide(req: Request) {
  if (!req.membership?.permissions.includes("*")) throw new ForbiddenError("Business-wide access required.");
}

router.get(root + "/data-quality", ...identity, async (req, res) => {
  requireBusinessWide(req);
  res.json({ data: await getDirectoryQuality(getBusinessId(req)) });
});

router.get(root + "/identity/:id/matches", ...identity, async (req, res) => {
  requireBusinessWide(req);
  const businessId = getBusinessId(req);
  const business = await db.execute<{ country: string | null }>(sql`SELECT country FROM businesses WHERE id=${businessId}`);
  res.json({ data: await findContactMatches(businessId, parse(idSchema, req.params.id), business.rows[0]?.country ?? null) });
});

router.get(root + "/identity/:id/review/:target", ...identity, async (req, res) => {
  requireBusinessWide(req);
  const businessId = getBusinessId(req);
  const ids = [parse(idSchema, req.params.id), parse(idSchema, req.params.target)];
  const profiles = await reviewIdentity(businessId, ids[0]!, ids[1]!);
  const balances = await Promise.all(ids.map(async (id) => ({
    id, credit: await getCustomerCreditSummary(businessId, id),
    storeCredit: await getCustomerStoreCredit(businessId, id), loyalty: await getLoyaltyOverview(businessId, id),
  })));
  res.json({ data: { profiles, balances } });
});

router.post(root + "/identity/:id/link", ...identity, requireFullAccess, async (req, res) => {
  requireBusinessWide(req);
  const body = parse(z.object({ targetId: idSchema, confirm: z.literal(true), undo: z.boolean().default(false) }).strict(), req.body);
  await changeIdentityLink(getBusinessId(req), req.user!.id, parse(idSchema, req.params.id), body.targetId, body.undo);
  res.status(204).end();
});

router.get(root + "/identity/:id/woocommerce", ...identity, async (req, res) => {
  requireBusinessWide(req);
  const businessId = getBusinessId(req);
  const customerId = parse(idSchema, req.params.id);
  const stores = await db.execute(sql`SELECT id,name FROM integrations WHERE business_id=${businessId} AND platform='woocommerce' ORDER BY name`);
  res.json({ data: { stores: stores.rows, links: await listWooIdentityLinks(businessId, customerId) } });
});

router.post(root + "/identity/:id/woocommerce", ...identity, requireFullAccess, async (req, res) => {
  requireBusinessWide(req);
  const input = parse(z.object({ integrationId: idSchema, externalId: z.string().trim().regex(/^[1-9]\d{0,15}$/),
    evidence: z.string().trim().min(3).max(240).nullable() }).strict(), req.body);
  await changeWooIdentityLink(getBusinessId(req), req.user!.id, parse(idSchema, req.params.id),
    input.integrationId, input.externalId, input.evidence);
  res.status(204).end();
});

router.patch(root + "/profiles/:id/feedback/:feedbackId", ...read, requireFullAccess, requirePermission("customers.intelligence.feedback"), async (req, res) => {
  const input = parse(z.object({ status: z.enum(["open","resolved"]) }).strict(), req.body);
  const id = parse(idSchema, req.params.id);
  const feedbackId = parse(idSchema, req.params.feedbackId);
  const businessId = getBusinessId(req);
  const locationId = getLocationId(req);
  await db.transaction(async (tx) => {
    const result = await tx.execute(sql`UPDATE crm_feedback SET status=${input.status},resolved_at=${input.status === "resolved" ? sql`now()` : null}
      WHERE business_id=${businessId} AND location_id=${locationId} AND customer_id=${id} AND id=${feedbackId}
      AND status<>${input.status} RETURNING id`);
    if (!result.rows.length) throw new NotFoundError("Feedback is unavailable or already has that status.");
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: req.user!.id, action: "customer.feedback_status_changed",
      entityType: "crm_feedback", entityId: feedbackId, metadata: { status: input.status } });
  });
  res.status(204).end();
});

router.post(root + "/profiles/:id/feedback", ...read, requireFullAccess, requirePermission("customers.intelligence.feedback"), async (req, res) => {
  const body = parse(z.object({
    category: z.enum(["suggestion", "complaint", "praise"]),
    note: z.string().trim().min(1).max(1000),
    rating: z.number().int().min(1).max(5).optional(),
  }).strict(), req.body);
  const businessId = getBusinessId(req);
  const customer = await getProfileCustomer(businessId, parse(idSchema, req.params.id));
  const locationId = getLocationId(req);
  await db.transaction(async (tx) => {
    const result = await tx.execute<{ id: number }>(sql`
      INSERT INTO crm_feedback (business_id, location_id, customer_id, category, note, rating, created_by)
      VALUES (${businessId},${locationId},${customer.id},${body.category},${body.note},${body.rating ?? null},${req.user!.id}) RETURNING id
    `);
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: req.user!.id, action: "customer.feedback_recorded",
      entityType: "crm_feedback", entityId: result.rows[0]!.id, metadata: { customerId: customer.id },
    });
  });
  res.status(201).json({ data: null });
});

router.get(root + "/campaigns", ...campaigns, async (req, res) => {
  res.json({ data: await listCampaigns(getBusinessId(req), getLocationId(req)) });
});

router.post(root + "/campaigns", ...campaigns, requireFullAccess, async (req, res) => {
  const body = parse(z.object({
    name: z.string().trim().min(1).max(100), channel: z.enum(["email", "sms", "whatsapp"]), filters,
    message: z.string().trim().min(1).max(1000), promotionId: idSchema.optional(),
  }).strict(), req.body);
  if (body.promotionId !== undefined && !callerHasPermission(req, "promotions.view")) {
    throw new ForbiddenError("Promotion access is required to link a campaign offer.");
  }
  const id = await createCampaign(getBusinessId(req), getLocationId(req), req.user!.id, body);
  res.status(201).json({ data: { id } });
});

router.get(root + "/campaigns/:id/performance", ...campaigns, async (req, res) => {
  res.json({ data: await getCampaignPerformance(getBusinessId(req), getLocationId(req), parse(idSchema, req.params.id)) });
});

router.get(root + "/campaigns/:id/preview", ...campaigns, async (req, res) => {
  const scope = await scopeFor(req, { scope: "location" });
  res.json({ data: await previewCampaign(scope, getLocationId(req), parse(idSchema, req.params.id), 90) });
});

router.post(root + "/campaigns/:id/schedule", ...campaigns, requireFullAccess,
  requirePermission("customers.intelligence.approve_campaigns"), requirePermission("comms.manage"), async (req, res) => {
    const input = parse(z.object({ at: z.iso.datetime({ offset: true }), unitCostMinor: z.number().int().min(0).max(1000000).nullable() }).strict(), req.body);
    await scheduleCampaign(getBusinessId(req), getLocationId(req), req.user!.id, parse(idSchema, req.params.id), new Date(input.at), input.unitCostMinor);
    res.status(204).end();
  },
);

router.post(root + "/campaigns/:id/:decision", ...campaigns, requireFullAccess, requirePermission("customers.intelligence.approve_campaigns"), async (req, res) => {
  const scope = await scopeFor(req, { scope: "location" });
  const decision = parse(z.enum(["approve", "cancel"]), req.params.decision);
  await changeCampaign(scope, getLocationId(req), req.user!.id, parse(idSchema, req.params.id), decision === "cancel", 90);
  res.status(204).end();
});

router.get(root + "/campaigns/:id/recipients", ...campaigns, requirePermission("comms.manage"), async (req, res) => {
  res.json({ data: await listManualRecipients(getBusinessId(req), getLocationId(req), parse(idSchema, req.params.id)) });
});

router.post(root + "/campaigns/:id/recipients/:customerId/prepare", ...campaigns, requireFullAccess, requirePermission("comms.manage"), async (req, res) => {
  parse(z.object({ confirm: z.literal(true) }).strict(), req.body);
  res.set("Cache-Control", "no-store");
  res.json({ data: await prepareManualMessage(getBusinessId(req), getLocationId(req), req.user!.id,
    parse(idSchema, req.params.id), parse(idSchema, req.params.customerId)) });
});

router.get(root + "/offers", ...read, requirePermission("promotions.manage"), async (req, res) => {
  res.json({ data: await listDraftOffers(getBusinessId(req), getLocationId(req)) });
});

router.post(root + "/offers/:id/audience", ...read, requireFullAccess, requirePermission("promotions.manage"), async (req, res) => {
  const data = parse(z.object({ customerId: idSchema.optional(), filters: filters.optional(), confirm: z.literal(true) }).strict(), req.body);
  if ((data.customerId === undefined) === (data.filters === undefined)) throw new BadRequestError("Choose one customer or segment.");
  const scope = await scopeFor(req, { scope: "location" });
  const ids = data.customerId === undefined
    ? (await buildDashboard(scope, false, 30, 90, data.filters ?? {})).selected.map(({ id }) => id)
    : [data.customerId];
  const audience = await assignOfferAudience(scope.businessId, getLocationId(req), req.user!.id, parse(idSchema, req.params.id), ids);
  res.json({ data: { audience } });
});

const acquisition = [...read, requirePermission("customers.intelligence.acquisition")] as const;
const acquisitionSource = z.enum(acquisitionSources);
const monthSchema = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/);
const evidenceSchema = z.string().trim().min(3).max(240);

router.get(root + "/acquisition", ...acquisition, async (req, res) => {
  // The first purchase may be at another outlet. Business-wide visibility is
  // required to establish that fact without exposing another outlet's records.
  requireBusinessWide(req);
  const scope = await scopeFor(req, { scope: "location" });
  const month = parse(monthSchema, req.query.month ?? scope.asOf.slice(0, 7));
  res.json({ data: await getAcquisitionReport(scope, getLocationId(req), month, canSeeProfit(req)) });
});

router.post(root + "/acquisition", ...acquisition, requireFullAccess, async (req, res) => {
  requireBusinessWide(req);
  const data = parse(z.object({ customerId: idSchema, source: acquisitionSource, evidence: evidenceSchema,
    code: z.uuid().optional(), minimumMinor: z.number().int().min(1).max(1000000000).optional(),
    returnDays: z.number().int().min(1).max(120).optional() }).strict(), req.body);
  await recordAcquisition(getBusinessId(req), getLocationId(req), req.user!.id, data);
  res.status(204).end();
});

router.post(root + "/acquisition/spend", ...acquisition, requireFullAccess, requirePermission("reports.financial.view"), async (req, res) => {
  requireBusinessWide(req);
  const data = parse(z.object({ month: monthSchema, source: acquisitionSource,
    amountMinor: z.number().int().min(0).max(10000000000), evidence: evidenceSchema }).strict(), req.body);
  await recordAcquisitionSpend(getBusinessId(req), getLocationId(req), req.user!.id, data);
  res.status(204).end();
});

router.post(root + "/referrals/:id/code", ...acquisition, requireFullAccess, async (req, res) => {
  requireBusinessWide(req);
  const code = await issueReferralCode(getBusinessId(req), getLocationId(req), req.user!.id, parse(idSchema, req.params.id));
  res.json({ data: { code } });
});

router.patch(root + "/profiles/:id/marketing-preference", ...read, requireFullAccess, requirePermission("customers.edit"), async (req, res) => {
  const body = parse(z.object({ preferred: z.enum(["email","sms","whatsapp"]).nullable(), suppressed: z.boolean() }).strict(), req.body);
  await saveContactPreference(getBusinessId(req), parse(idSchema, req.params.id), req.user!.id, body.preferred, body.suppressed);
  res.status(204).end();
});

router.get(root + "/unsubscribe/:token", (req, res) => {
  parseUnsubscribeToken(parse(z.string(), req.params.token));
  res.set("Referrer-Policy", "no-referrer").set("Content-Security-Policy", "default-src 'none'; form-action 'self'")
    .type("html").send('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Marketing opt-out</title><main><h1>Stop marketing messages</h1><form method="post"><button type="submit">Confirm opt-out</button></form></main></html>');
});

router.post(root + "/unsubscribe/:token", async (req, res) => {
  const token = parseUnsubscribeToken(parse(z.string(), req.params.token));
  await setCustomerConsent(token.businessId, token.customerId, null, { marketingOptIn: false });
  res.set("Referrer-Policy", "no-referrer").type("html")
    .send('<!doctype html><html lang="en"><title>Marketing opt-out</title><main><h1>Marketing opt-out saved</h1></main></html>');
});

router.use(root, (error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(error);
  if (error instanceof BadRequestError || error instanceof ForbiddenError || error instanceof NotFoundError || error instanceof ConflictError) {
    const status = error instanceof BadRequestError ? 400 : error instanceof ForbiddenError ? 403 : error instanceof NotFoundError ? 404 : 409;
    return res.status(status).json({ success: false, message: error.message });
  }
  // SQL exceptions can contain campaign content and customer contact values.
  const source = error instanceof Error && error.cause ? error.cause : error;
  const code = source && typeof source === "object" && "code" in source && typeof source.code === "string" && /^[0-9A-Z]{5}$/.test(source.code)
    ? source.code : undefined;
  console.error("Customer intelligence request failed", { code });
  return res.status(code === "57014" ? 503 : 500).json({
    success: false,
    message: code === "57014" ? "The analysis took too long. Try a smaller location or channel scope." : "Customer intelligence is temporarily unavailable.",
  });
});

export default router;
