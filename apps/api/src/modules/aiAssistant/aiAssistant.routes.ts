import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { requireAuth } from "../../middleware/auth.js";
import { requireBusinessContext } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";
import { createMockAssistant } from "./aiAssistant.service.js";
import { businessAnswerSchema } from "./aiBusinessTools.js";
import { businessRegistry as registry } from "./aiBusinessRegistry.js";
import { explainAssistantResults } from "./aiExplanation.js";
import { loadAssistantAccess, type AssistantAccess } from "./aiAccess.js";
import { assistantPolicySchema } from "./aiPolicy.js";
import { getAssistantUsage } from "./aiQuota.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { createAssistantChat, deleteAssistantChat, getAssistantChat, listAssistantChats, readAssistantChat,
  readAssistantTurn, renameAssistantChat, saveAssistantTurn, storedAnswerSchema } from "./aiConversations.js";
import { findHelpTopic, readHelpTopic } from "./aiProductHelp.js";
import { exportAssistantReport, readScenarioSalesChange } from "./aiReportExport.js";
import { recordAudit } from "../../services/audit.js";
import { rateLimit } from "express-rate-limit";
import { briefingSettings, buildBusinessReview, readBriefingPreferences, reviewInput, saveBriefingPreferences } from "./aiBriefings.js";
import { confirmDraft, draftConfirmInput, draftPreviewInput, findDraftKind, listDrafts, previewDraft } from "./aiDrafts.js";

const policy = assistantPolicySchema.parse({ enabled: env.aiAssistantMockEnabled, inputTokens: 16_384, outputTokens: 512,
  timeoutMs: 18_000, toolLimit: 2, monthlyRequests: 500, monthlyTokens: 4_500_000, monthlyCostMicros: 0,
  requestsPerMinute: 10, concurrentRequests: 2 });
const ask = createMockAssistant(policy, registry);

const labels: Record<string, [string, string]> = {
  invoiceNetSales: ["Net invoice sales", "নিট ইনভয়েস বিক্রি"],
  postedNetProfit: ["Posted P&L", "হিসাবভুক্ত লাভ-ক্ষতি"],
  incurredExpenses: ["Incurred expenses", "সংঘটিত খরচ"],
  inventorySummary: ["Inventory health summary", "মজুতের সারাংশ"],
  lowStockOnHand: ["Low stock by on-hand quantity", "হাতে থাকা পরিমাণ অনুযায়ী কম মজুত"],
  customerReceivables: ["Outstanding customer receivables", "গ্রাহকের কাছে বকেয়া পাওনা"],
  supplierPayables: ["Outstanding supplier payables", "সরবরাহকারীকে বকেয়া দেনা"],
  locationComparison: ["Branch sales and expenses", "শাখাভিত্তিক বিক্রি ও খরচ"],
  inventoryClearance: ["Inventory clearance", "মজুত ছাড়"],
  stockForecast: ["Inventory forecast", "মজুত পূর্বাভাস"],
  supplierPerformance: ["Supplier scorecard", "সরবরাহকারীর স্কোরকার্ড"],
  customerIntelligence: ["Customer Intelligence", "গ্রাহক বিশ্লেষণ"],
  pricingIntelligence: ["Pricing review", "দাম পর্যালোচনা"],
  cashForecast: ["Cash forecast", "নগদ প্রবাহের পূর্বাভাস"],
  lossPrevention: ["Open loss-prevention alerts", "খোলা ঝুঁকির সতর্কতা"],
  employeeCommission: ["Employee commission", "কর্মীর কমিশন"],
  stockBalancing: ["Stock balancing", "মজুত ভারসাম্য"],
  businessGrowth: ["Business growth", "ব্যবসার প্রবৃদ্ধি"],
};
const advancedSummary: Record<string, { field: string; unit: [string, string] }> = {
  inventoryClearance: { field: "clearanceReviews", unit: ["clearance reviews", "টি ছাড় পর্যালোচনা"] },
  stockForecast: { field: "expectedUnits", unit: ["forecast units", "একক পূর্বাভাস"] },
  supplierPerformance: { field: "supplierScore", unit: ["score out of 100", "১০০-তে স্কোর"] },
  customerIntelligence: { field: "customers", unit: ["customers with recorded purchase activity", "জন কেনাকাটা করা গ্রাহক"] },
  pricingIntelligence: { field: "pricingReviews", unit: ["prices to review", "টি দাম পর্যালোচনার জন্য"] },
  cashForecast: { field: "projectedClosing", unit: ["projected closing cash", "সমাপনী নগদের পূর্বাভাস"] },
  lossPrevention: { field: "alertRowsShown", unit: ["alerts shown", "টি সতর্কতা দেখানো হয়েছে"] },
  employeeCommission: { field: "commissionEarned", unit: ["earned commission", "অর্জিত কমিশন"] },
  stockBalancing: { field: "transferSuggestions", unit: ["transfer suggestions", "টি স্থানান্তরের পরামর্শ"] },
  businessGrowth: { field: "merchandiseRevenue", unit: ["net merchandise revenue", "পণ্যের নিট রাজস্ব"] },
};
const limitations: Record<string, [string, string]> = {
  ledger_coverage: ["The posted ledger does not cover the selected period.", "বেছে নেওয়া সময়ের সম্পূর্ণ হিসাব লেজারে নেই।"],
  select_fewer_locations: ["Select up to 50 locations.", "সর্বোচ্চ ৫০টি লোকেশন বেছে নিন।"],
  select_multiple_locations: ["Select at least two authorized locations.", "অনুমোদিত অন্তত দুটি লোকেশন বেছে নিন।"],
  select_single_location: ["Select one active location for this report.", "এই প্রতিবেদনের জন্য একটি সক্রিয় লোকেশন বেছে নিন।"],
  mixed_currency: ["Some supplier balances are in another or unknown currency.", "কিছু সরবরাহকারীর বকেয়া অন্য বা অজানা মুদ্রায় আছে।"],
  insufficient_forecast: ["The source report has insufficient data to project a cash balance.", "নগদের পূর্বাভাসের জন্য উৎস প্রতিবেদনে পর্যাপ্ত তথ্য নেই।"],
};

function describe(result: z.output<typeof businessAnswerSchema>, index: 0 | 1) {
  const label = labels[result.metric]?.[index] ?? result.basis;
  const summarize = (measure: typeof result.current) => {
    if (measure.status === "unavailable") return limitations[measure.reason]?.[index];
    const values = measure.values;
    const advanced = advancedSummary[result.metric];
    if (advanced) {
      const value = values[advanced.field];
      if (value === undefined) return ["The report has insufficient evidence for this estimate", "এই অনুমানের জন্য প্রতিবেদনে পর্যাপ্ত তথ্য নেই"][index];
      return `${typeof value === "string" ? `${result.currency} ` : ""}${value} ${advanced.unit[index]}`;
    }
    if (result.metric === "postedNetProfit") return index === 1
      ? `মোট লাভ ${result.currency} ${values.grossProfit}, নিট লাভ ${result.currency} ${values.netProfit}`
      : `gross profit ${result.currency} ${values.grossProfit}, net profit ${result.currency} ${values.netProfit}`;
    if (result.metric === "locationComparison") return index === 1
      ? `নিট বিক্রি ${result.currency} ${values.netSales}, খরচ ${result.currency} ${values.expenses}`
      : `net sales ${result.currency} ${values.netSales}, expenses ${result.currency} ${values.expenses}`;
    const primary = values.netSales ?? values.expenses ?? values.receivable ?? values.payable;
    if (typeof primary === "string") return `${result.currency} ${primary}`;
    if (result.metric === "inventorySummary") return index === 1
      ? `${values.variantLocations}টি পণ্য-লোকেশন রেকর্ড${values.knownInventoryCost === undefined ? "" : `, জানা মজুতমূল্য ${result.currency} ${values.knownInventoryCost}`}`
      : `${values.variantLocations} variant-location records${values.knownInventoryCost === undefined ? "" : `, known inventory cost ${result.currency} ${values.knownInventoryCost}`}`;
    return index === 1 ? `${measure.rows?.length ?? 0}টি পণ্য দেখানো হয়েছে` : `${measure.rows?.length ?? 0} products shown`;
  };
  const format = (value: string, range: typeof result.period) => range ? `${value} (${range.from} – ${range.to})` : value;
  const current = summarize(result.current) ?? label;
  if (result.current.status === "unavailable") return current;
  const prior = result.comparison ? summarize(result.comparison) : undefined;
  return `${label} — ${format(current, result.period)}${prior ? `, ${index === 1 ? "আগের সময়ে" : "compared with"} ${format(prior, result.comparisonPeriod)}` : ""}.`;
}

const router = Router();
const auth = [requireAuth, requireBusinessContext()] as const;
const reviewLimit = rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: (req) => String(req.user!.id), standardHeaders: "draft-7", legacyHeaders: false });
const draftLimit = rateLimit({ windowMs: 60_000, limit: 30, keyGenerator: (req) => String(req.user!.id), standardHeaders: "draft-7", legacyHeaders: false });
const titleSchema = z.strictObject({ title: z.string().trim().min(1).max(100) });
const pageSchema = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1),
  search: z.string().trim().max(100).default("") });
const cursorSchema = z.object({ before: z.coerce.number().int().positive().max(2_147_483_647).optional() });

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestError("Invalid assistant request.");
  return parsed.data;
}

async function accessFor(req: Request) {
  if (!policy.enabled) throw new ForbiddenError("Assistant access is unavailable.", "AI_ACCESS_DENIED");
  return loadAssistantAccess(req);
}

function withAccess(handler: (req: Request, res: Response, access: AssistantAccess) => Promise<void>) {
  return async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      await handler(req, res, await accessFor(req));
    } catch (err) {
      sendSafeError(res, err, "Unable to load the assistant.");
    }
  };
}

router.get("/api/ai/usage", ...auth, withAccess(async (_req, res, access) => {
  res.json({ success: true, data: await getAssistantUsage(access.businessId, policy) });
}));
router.get("/api/ai/briefing-preferences", ...auth, withAccess(async (_req, res, access) => {
  res.json({ success: true, data: await readBriefingPreferences(access) });
}));
router.put("/api/ai/briefing-preferences", ...auth, withAccess(async (req, res, access) => {
  res.json({ success: true, data: await saveBriefingPreferences(access, parse(briefingSettings, req.body)) });
}));
router.post("/api/ai/reviews", ...auth, reviewLimit, withAccess(async (req, res, access) => {
  res.json({ success: true, data: await buildBusinessReview(access, parse(reviewInput, req.body)) });
}));
router.get("/api/ai/drafts", ...auth, withAccess(async (_req, res, access) => {
  res.json({ success: true, data: await listDrafts(access) });
}));
router.post("/api/ai/drafts/preview", ...auth, draftLimit, withAccess(async (req, res, access) => {
  res.json({ success: true, data: await previewDraft(access, parse(draftPreviewInput, req.body)) });
}));
router.post("/api/ai/drafts/:id/confirm", ...auth, draftLimit, withAccess(async (req, res, access) => {
  const { digest } = parse(draftConfirmInput, req.body);
  res.json({ success: true, data: await confirmDraft(access, parse(z.uuid(), req.params.id), digest) });
}));
router.get("/api/ai/conversations", ...auth, withAccess(async (req, res, access) => {
  const { page, search } = parse(pageSchema, req.query);
  res.json({ success: true, data: await listAssistantChats(access, page, search) });
}));
router.post("/api/ai/conversations", ...auth, withAccess(async (req, res, access) => {
  const { title } = parse(titleSchema, req.body);
  res.status(201).json({ success: true, data: await createAssistantChat(access, title) });
}));
router.get("/api/ai/conversations/:id", ...auth, withAccess(async (req, res, access) => {
  const id = parse(z.uuid(), req.params.id);
  const { before } = parse(cursorSchema, req.query);
  res.json({ success: true, data: await readAssistantChat(access, id, before, registry.canReadMetric) });
}));
router.patch("/api/ai/conversations/:id", ...auth, withAccess(async (req, res, access) => {
  const id = parse(z.uuid(), req.params.id);
  const { title } = parse(titleSchema, req.body);
  res.json({ success: true, data: await renameAssistantChat(access, id, title) });
}));
router.delete("/api/ai/conversations/:id", ...auth, withAccess(async (req, res, access) => {
  await deleteAssistantChat(access, parse(z.uuid(), req.params.id));
  res.status(204).end();
}));
router.get("/api/ai/conversations/:id/turns/:turnId/export.:format", ...auth, reviewLimit, withAccess(async (req, res, access) => {
  if (!access.features.has("exports")) throw new ForbiddenError("Report export is unavailable.");
  const answer = await readAssistantTurn(access, parse(z.uuid(), req.params.id),
    parse(z.coerce.number().int().positive().max(2_147_483_647), req.params.turnId), registry.canReadMetric);
  if (!answer.results.some(({ current, comparison }) => current.status === "available" || comparison?.status === "available")) {
    throw new BadRequestError("The answer has no report evidence to export.");
  }
  const file = await exportAssistantReport(answer.results, parse(z.enum(["csv", "xlsx"]), req.params.format));
  await recordAudit({ businessId: access.businessId, actorUserId: access.actorUserId, action: "ai.report.export", entityType: "assistant_report",
    metadata: { metrics: answer.results.map(({ metric }) => metric) } });
  res.type(file.contentType).attachment(file.filename).send(file.body);
}));

router.post("/api/ai/ask", ...auth, async (req, res) => {
  const cancel = new AbortController();
  const onClose = () => { if (!res.writableEnded) cancel.abort(); };
  res.once("close", onClose);
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const body = parse(z.record(z.string(), z.unknown()), req.body);
    const { conversationId, ...question } = body;
    const id = parse(z.uuid().optional(), conversationId);
    const access = await accessFor(req);
    if (id && access) await getAssistantChat(access, id);
    const result = await ask(req, question, cancel.signal);
    const results = businessAnswerSchema.array().parse(result.results);
    const text = parse(z.string().trim().min(1).max(2000), question.question);
    const index = /\p{Script=Bengali}/u.test(text) ? 1 : 0;
    const first = results[0];
    const topic = first ? undefined : findHelpTopic(text);
    const help = topic ? readHelpTopic(topic, access.permissions, index === 1) : undefined;
    const scenarioSalesChange = !first && access.businessWide && result.scope.kind === "business" ? readScenarioSalesChange(text) : undefined;
    const draftKind = first ? undefined : findDraftKind(text);
    const message = first ? describe(first, index) : help ? help.title
      : scenarioSalesChange !== undefined ? "Preview this hypothetical sales change in Financial Scenarios. The forecast assumptions appear alongside the results."
      : draftKind ? "Enter the proposal details to preview them before confirming the draft."
      : topic ? "This workflow is unavailable for your current access."
      : result.reason === "unavailable" ? ["This metric is unavailable for your current access or scope.",
        "বর্তমান অনুমতি বা লোকেশন পরিসরে এই তথ্য পাওয়া যায় না।"][index]
        : ["Ask about a business report. Include a variant ID for inventory forecasts or a supplier ID for supplier scorecards.",
          "ব্যবসার প্রতিবেদন নিয়ে প্রশ্ন করুন। মজুতের পূর্বাভাসের জন্য ভ্যারিয়েন্ট আইডি বা সরবরাহকারীর স্কোরের জন্য সরবরাহকারীর আইডি দিন।"][index];
    const notes = explainAssistantResults(results, index === 1);
    const answer = storedAnswerSchema.parse({ ...result, results, message, help, scenarioSalesChange, draftKind,
      ...((help || draftKind || scenarioSalesChange !== undefined) ? { reason: undefined } : {}), ...(notes.length ? { notes } : {}) });
    cancel.signal.throwIfAborted();
    const turn = id && access ? await saveAssistantTurn(access, id, text, answer) : undefined;
    res.json({ success: true, data: { ...answer, ...(turn ? { turn } : {}) } });
  } catch (err) {
    if (!cancel.signal.aborted) sendSafeError(res, err, "Unable to answer the business question.");
  } finally {
    res.off("close", onClose);
  }
});
export default router;
