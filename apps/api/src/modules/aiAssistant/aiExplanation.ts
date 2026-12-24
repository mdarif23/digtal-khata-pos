import { z } from "zod";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import type { businessAnswerSchema } from "./aiBusinessTools.js";

const citation = z.strictObject({ result: z.int().min(0).max(4), period: z.enum(["current", "comparison"]),
  field: z.string().max(80), rowId: z.int().positive().optional() });
export const assistantNotesSchema = z.array(z.strictObject({ kind: z.enum(["explanation", "recommendation"]),
  text: z.string().max(600), evidence: z.array(citation).min(1).max(8) })).max(12);

type Note = z.infer<typeof assistantNotesSchema>[number];
type Citation = z.infer<typeof citation>;
type Evidence = z.output<typeof businessAnswerSchema>;

export function explainAssistantResults(results: Evidence[], bangla: boolean) {
  const notes: Note[] = [];
  function add(kind: Note["kind"], text: string, evidence: Citation[]) {
    const present = evidence.every(({ result, period, field, rowId }) => {
      const measure = results[result]?.[period];
      if (measure?.status !== "available") return false;
      const entry = rowId === undefined ? measure : measure.rows?.find((row) => row.id === rowId);
      return entry && (Object.hasOwn(entry.values, field) || Object.hasOwn(entry.facts ?? {}, field));
    });
    if (present) notes.push({ kind, text, evidence });
  }
  for (const [index, result] of results.entries()) {
    if (result.current.status !== "available") continue;
    const { values, facts, rows } = result.current;
    const cite = (field: string, rowId?: number): Citation => ({ result: index, period: "current", field, rowId });
    const pair = (...fields: string[]) => fields.flatMap((field): Citation[] => [cite(field), { result: index, period: "comparison", field }]);
    const recommend = (en: string, bn: string, ...evidence: Citation[]) => add("recommendation", bangla ? bn : en, evidence);
    const explain = (en: string, bn: string, ...evidence: Citation[]) => add("explanation", bangla ? bn : en, evidence);
    const earlier = result.comparison?.status === "available" ? result.comparison.values : undefined;
    const positive = (field: string) => Number(values[field]) > 0;
    const delta = (field: string) => {
      const before = earlier?.[field];
      const after = values[field];
      return typeof before === "string" && typeof after === "string" ? decimalToMinor(after) - decimalToMinor(before) : null;
    };
    const signed = (amount: bigint) => `${result.currency} ${amount > 0n ? "+" : ""}${formatMinor(amount)}`;

    switch (result.metric) {
      case "invoiceNetSales": {
        const invoice = delta("invoiceSales"), refunds = delta("refunds"), net = delta("netSales");
        if (invoice !== null && refunds !== null && net === invoice - refunds) {
          explain(`Invoice totals contributed ${signed(invoice)} and refunds contributed ${signed(-refunds)} to the ${signed(net)} net sales change.`,
            `নিট বিক্রির ${signed(net)} পরিবর্তনের মধ্যে ইনভয়েসের প্রভাব ${signed(invoice)} এবং ফেরতের প্রভাব ${signed(-refunds)}।`,
            ...pair("invoiceSales", "refunds", "netSales"));
        }
        break;
      }
      case "postedNetProfit": {
        const revenue = delta("netRevenue"), cogs = delta("cogs"), operating = delta("operatingExpenses"), interest = delta("interest");
        if (revenue !== null && cogs !== null && operating !== null && interest !== null && delta("netProfit") === revenue - cogs - operating - interest) {
          explain(`Changes contributing to posted profit were ${signed(revenue)} from revenue, ${signed(-cogs)} from cost of goods, ${signed(-operating)} from operating expenses, and ${signed(-interest)} from interest.`,
            `হিসাবভুক্ত লাভের পরিবর্তনে রাজস্বের প্রভাব ${signed(revenue)}, পণ্য খরচের ${signed(-cogs)}, পরিচালন খরচের ${signed(-operating)} এবং সুদের ${signed(-interest)}।`,
            ...pair("netRevenue", "cogs", "operatingExpenses", "interest"));
        }
        break;
      }
      case "locationComparison": {
        if (result.comparison?.status !== "available") break;
        const previous = new Map(result.comparison.rows?.map((row) => [row.id, row.values.netSales]));
        const changes = (rows ?? []).flatMap((row) => {
          const before = previous.get(row.id);
          const after = row.values.netSales;
          return typeof before === "string" && typeof after === "string"
            ? [{ id: row.id, change: decimalToMinor(after) - decimalToMinor(before) }] : [];
        });
        const largest = changes.reduce<(typeof changes)[number] | undefined>((best, row) =>
          !best || (row.change ** 2n > best.change ** 2n) ? row : best, undefined);
        if (largest && largest.change !== 0n) {
          explain(`The branch cited below had the largest net sales movement among the branches shown (${signed(largest.change)}).`,
            `দেখানো শাখাগুলোর মধ্যে নিচের শাখায় নিট বিক্রির পরিবর্তন সবচেয়ে বেশি (${signed(largest.change)})।`,
            cite("netSales", largest.id), { result: index, period: "comparison", field: "netSales", rowId: largest.id });
        }
        break;
      }
      case "inventoryClearance":
        if (rows?.[0]) recommend("Review the suggested clearance quantity alongside the stock’s movement and applicable selling costs.",
          "ছাড়ের পরিমাণ পর্যালোচনার সময় মজুতের বিক্রির গতি ও বিক্রয় খরচ দেখুন।", cite("suggestedUnits", rows[0].id), cite("observation", rows[0].id));
        break;
      case "stockForecast":
        if (facts?.method === "launch_assumption") {
          explain("The forecast uses the report’s configured launch assumption for this variant.",
            "এই ভ্যারিয়েন্টের পূর্বাভাসে প্রতিবেদনে নির্ধারিত উদ্বোধনী চাহিদার অনুমান ব্যবহার করা হয়েছে।",
            cite("method"), cite("expectedUnits"), cite("confidence"));
        } else if (facts?.method === "business_adjusted") {
          explain("The forecast report adjusted demand using configured business assumptions.",
            "পূর্বাভাস প্রতিবেদনে নির্ধারিত ব্যবসায়িক অনুমান দিয়ে চাহিদা সমন্বয় করা হয়েছে।",
            cite("method"), cite("expectedUnits"), cite("confidence"));
        } else if (values.expectedUnits !== undefined) {
          explain("The demand estimate uses recorded sales and the forecast report’s confidence assessment.",
            "চাহিদার হিসাবটি রেকর্ড করা বিক্রি ও পূর্বাভাস প্রতিবেদনের নির্ভরযোগ্যতার মূল্যায়ন ব্যবহার করে।",
            cite("expectedUnits"), cite("confidence"), cite("horizonDays"));
        } else {
          explain("The forecast report returned insufficient evidence for a demand estimate over the selected horizon.",
            "বেছে নেওয়া সময়ের চাহিদা অনুমানের জন্য পূর্বাভাস প্রতিবেদনে পর্যাপ্ত তথ্য পাওয়া যায়নি।", cite("confidence"), cite("horizonDays"));
        }
        if (positive("suggestedPurchaseUnits")) recommend("Review the suggested order quantity and incoming stock before committing to a purchase.",
          "কেনাকাটা চূড়ান্ত করার আগে প্রস্তাবিত পরিমাণ ও আসন্ন মজুত দেখুন।",
          cite("suggestedPurchaseUnits"), cite("scheduledIncomingUnits"), ...(facts?.orderBy ? [cite("orderBy")] : []));
        break;
      case "supplierPerformance":
        if (facts?.confidence === "insufficient") recommend("Collect delivery and inspection records before relying on a supplier rating.",
          "সরবরাহকারীর রেটিং ব্যবহার করার আগে সরবরাহ ও পরিদর্শনের রেকর্ড সংগ্রহ করুন।", cite("confidence"), cite("scoreCoveragePercent"));
        break;
      case "customerIntelligence":
        if (positive("atRiskCustomers")) recommend("Review the at-risk segment and recent purchasing activity before choosing a retention offer.",
          "গ্রাহক ধরে রাখার অফার বেছে নেওয়ার আগে ঝুঁকিতে থাকা গ্রাহকদের সাম্প্রতিক কেনাকাটা দেখুন।", cite("atRiskCustomers"), cite("returningCustomers"));
        break;
      case "pricingIntelligence":
        if (positive("belowCostProducts")) recommend("Review below-cost prices against landed cost, tax, and the configured margin target before making any change.",
          "দাম বদলানোর আগে খরচের নিচে থাকা দামের সঙ্গে ল্যান্ডেড খরচ, কর ও লক্ষ্যমাত্রা মিলিয়ে দেখুন।", cite("belowCostProducts"), cite("targetMarginPercent"));
        else if (positive("missingCostProducts")) recommend("Verify missing product costs before using margin recommendations.",
          "মার্জিনের পরামর্শ ব্যবহারের আগে অনুপস্থিত পণ্যের খরচ যাচাই করুন।", cite("missingCostProducts"));
        break;
      case "cashForecast":
        explain("Projected cash uses recorded opening cash and the forecast’s dated or estimated events. Review the excluded obligations alongside it.",
          "নগদের পূর্বাভাসে রেকর্ড করা শুরুর নগদ ও সম্ভাব্য লেনদেন ব্যবহৃত হয়েছে। বাদ পড়া দায়গুলোও দেখুন।",
          cite("openingCash"), cite("projectedClosing"), cite("excludedObligations"));
        if (Number(values.lowestProjectedClosing) < 0) recommend("Review planned receipts and payments due by the lowest projected cash date.",
          "সর্বনিম্ন নগদের পূর্বাভাস যে দিনের, সে দিনের মধ্যে নির্ধারিত আদায় ও পরিশোধ দেখুন।", cite("lowestProjectedClosing"), cite("lowCashDate"));
        break;
      case "lossPrevention":
        if (rows?.[0]) recommend("Review the cited alert’s transaction records and approvals before drawing a conclusion.",
          "সিদ্ধান্তে পৌঁছানোর আগে উল্লিখিত সতর্কতার লেনদেন ও অনুমোদনের রেকর্ড দেখুন।", cite("occurrences", rows[0].id), cite("severity", rows[0].id));
        break;
      case "employeeCommission":
        explain("The report records attributed sales, earned commission, and posted commission expense on their respective bases.",
          "প্রতিবেদনে দায়িত্বভিত্তিক বিক্রি, অর্জিত কমিশন ও হিসাবভুক্ত কমিশন খরচ নিজ নিজ ভিত্তিতে দেখানো হয়েছে।",
          cite("attributedRevenue"), cite("commissionEarned"), cite("commissionExpense"));
        break;
      case "stockBalancing":
        if (rows?.[0]) recommend("Recheck available stock and inbound supply on both ends before preparing a transfer.",
          "স্টক স্থানান্তরের আগে দুই শাখার উপলভ্য ও আসন্ন মজুত আবার যাচাই করুন।",
          cite("suggestedTransferUnits", rows[0].id), cite("destinationIncomingUnits", rows[0].id));
        break;
      case "businessGrowth": {
        const revenue = delta("merchandiseRevenue"), profit = delta("netProfit");
        if (revenue !== null && revenue > 0n && profit !== null && profit < 0n) recommend("Review posted expenses and margins. Merchandise revenue rose while posted profit fell.",
          "হিসাবভুক্ত খরচ ও মার্জিন দেখুন। পণ্যের রাজস্ব বেড়েছে, কিন্তু হিসাবভুক্ত লাভ কমেছে।", ...pair("merchandiseRevenue", "netProfit"));
        break;
      }
    }
  }
  return assistantNotesSchema.parse(notes);
}
