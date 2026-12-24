import { z } from "zod";
import type { DatedToolInput } from "./aiPeriods.js";

const metrics = [
  { name: "get_inventory_clearance", dated: false, pattern: /\b(?:inventory clearance|dead stock|clearance recommendations?)\b|অচল (?:স্টক|মজুত)|মজুত ছাড়ের পরামর্শ/giu },
  { name: "get_inventory_forecast", dated: false, subject: true, pattern: /\b(?:inventory forecast|stock forecast|demand forecast|forecast)\b|মজুত পূর্বাভাস|চাহিদার পূর্বাভাস/giu },
  { name: "get_supplier_performance", dated: true, subject: true, pattern: /\b(?:supplier performance|supplier scorecard)\b|সরবরাহকারীর কর্মদক্ষতা/giu },
  { name: "get_customer_intelligence", dated: false, pattern: /\b(?:customer intelligence|customer retention|customer segments)\b|গ্রাহক ধরে রাখা|গ্রাহক বিশ্লেষণ/giu },
  { name: "get_pricing_recommendations", dated: false, pattern: /\b(?:pricing recommendations?|price recommendations?|pricing intelligence)\b|মূল্যের পরামর্শ|দামের পরামর্শ/giu },
  { name: "get_cash_forecast", dated: false, pattern: /\b(?:cash flow forecast|cash forecast)\b|নগদ প্রবাহের পূর্বাভাস|নগদের পূর্বাভাস/giu },
  { name: "get_loss_prevention_alerts", dated: false, pattern: /\b(?:loss prevention alerts?|risk alerts?|fraud alerts?)\b|ঝুঁকির সতর্কতা/giu },
  { name: "get_employee_commission", dated: true, pattern: /\b(?:employee performance|employee commissions?|staff commissions?|commissions?)\b|কর্মীর কমিশন|কর্মী কমিশন/giu },
  { name: "get_stock_balancing", dated: false, pattern: /\b(?:stock balanc(?:e|ing)|transfer recommendations?|stock transfers?)\b|মজুত ভারসাম্য|স্টক ভারসাম্য/giu },
  { name: "get_business_growth", dated: true, pattern: /\b(?:business growth|growth analytics)\b|ব্যবসার প্রবৃদ্ধি|ব্যবসার বৃদ্ধি/giu },
  { name: "compare_locations", dated: true, pattern: /\b(?:by location|by branch|branches|locations|branch performance|location comparison)\b|শাখাগুলো|শাখা|লোকেশন/giu },
  { name: "get_low_stock_products", dated: false, pattern: /\b(?:low stock|low on stock|running low)\b|কম স্টক|স্টক কম|মজুত কম|কম মজুত/giu },
  { name: "get_customer_receivables", dated: false, pattern: /\b(?:customer dues?|customer receivables?|receivables?|customers owe(?: me)?)\b|কাস্টমার বাকি|গ্রাহকের? (?:বাকি|পাওনা)|গ্রাহক পাওনা/giu },
  { name: "get_supplier_payables", dated: false, pattern: /\b(?:supplier dues?|supplier payables?|payables?|owe suppliers)\b|সাপ্লায়ার(?:ের)? (?:বাকি|দেনা|পাওনা)|সরবরাহকারী(?:র)? (?:বাকি|দেনা|পাওনা)/giu },
  { name: "get_inventory_summary", dated: false, pattern: /\b(?:inventory|stock)(?: summary| value| valuation)?\b|ইনভেন্টরি|স্টকের মূল্য|মজুতের মূল্য|মজুত|স্টক/giu },
  { name: "get_profit_summary", dated: true, pattern: /\b(?:net profit|gross profit|profit|p&l|profit and loss)\b|নিট লাভ|মোট লাভ|লাভ|মুনাফা/giu },
  { name: "get_expense_summary", dated: true, pattern: /\b(?:operating expenses?|expenses?|spend|spent)\b|খরচ|ব্যয়|ব্যয়/giu },
  { name: "get_sales_summary", dated: true, pattern: /\b(?:net sales|invoice sales|sales|sale|sell|sold|bikri)\b|বিক্রি|বিক্রয়|বিক্রয়/giu },
] as const;

const periods = [
  ["today", /\b(?:today(?:'s)?|ajke|aj)\b|আজকের|আজকে|আজ/g], ["yesterday", /\byesterday\b|গতকাল/g],
  ["this_week", /\bthis week\b|এই সপ্তাহে|এই সপ্তাহ/g], ["last_week", /\blast week\b|গত সপ্তাহে|গত সপ্তাহ/g],
  ["this_month", /\b(?:this month|ei mashe)\b|এই মাসে|এই মাস/g], ["last_month", /\blast month\b|গত মাসে|গত মাস/g],
  ["this_quarter", /\bthis quarter\b|এই ত্রৈমাসিকে/g], ["this_year", /\bthis year\b|এই বছরে|এই বছর/g],
  ["7d", /\b(?:last|past) 7 days\b|গত [৭7] দিন(?:ে)?/g],
  ["30d", /\b(?:last|past) 30 days\b|গত (?:৩০|30) দিন(?:ে)?/g],
  ["90d", /\b(?:last|past) 90 days\b|গত (?:৯০|90) দিন(?:ে)?/g],
] as const;

const comparison = /\b(?:compare|comparison|versus|vs\.?|compared to|previous period)\b|তুলনা(?: করুন)?|আগের সময়ের সঙ্গে/g;
const filler = new Set("how much many what which is are was were my the did i me show give please tell about total amount of for in on to from and with business store summary list products items have has do does open variant amar amader er koto hoyeche hoyechhe hocche dekhao কত হলো হল হয়েছে হয়েছে আমার আমাদের ব্যবসার ব্যবসা দোকানের দোকান কী কি দেখান দেখাও বলুন মোট কতটা আছে কোন কোনগুলো পণ্য পণ্যগুলো ভ্যারিয়েন্ট এই জন্য থেকে পর্যন্ত ও এবং এর সাথে সঙ্গে করুন অবস্থা".split(" "));
const date = z.iso.date();

export function planQuestion(question: string): { name: string; input: DatedToolInput & { referenceId?: number }; related?: string } | null {
  let remaining = question.normalize("NFC").toLowerCase().trim().replace(/\s+/g, " ");
  remaining = remaining.replace(/^(?:(?:build|create|show) (?:a )?)?report(?: on| for|:)?\s+/u, "");
  const driver = /^why did (sales|profit) (?:fall|drop|decline|decrease|change|rise|increase)\b/.exec(remaining);
  if (driver) remaining = `compare ${driver[1]}${remaining.slice(driver[0].length)}`;
  const isComparison = remaining.replace(comparison, " ") !== remaining;
  remaining = remaining.replace(comparison, " ");
  const dates = remaining.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
  if (dates.length !== 0 && (dates.length !== 2 || dates.some((value) => !date.safeParse(value).success))) return null;
  if (dates.length) remaining = remaining.replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ");
  const ids = [...remaining.matchAll(/#(\d{1,10})\b/g)];
  if (ids.length > 1) return null;
  const referenceId = ids.length ? Number(ids[0]![1]) : undefined;
  if (referenceId !== undefined) {
    if (!Number.isInteger(referenceId) || referenceId < 1 || referenceId > 2_147_483_647) return null;
    remaining = remaining.replace(/#\d+\b/g, " ");
  }
  const selectedPeriods: (typeof periods)[number][0][] = [];
  for (const [preset, expression] of periods) {
    const rest = remaining.replace(expression, " ");
    if (rest !== remaining) selectedPeriods.push(preset);
    remaining = rest;
  }
  const [primary, secondary] = selectedPeriods;
  if ((dates.length && primary) || selectedPeriods.length > 2 || (secondary && (!isComparison ||
      !["today:yesterday", "this_week:last_week", "this_month:last_month"].includes(`${primary}:${secondary}`)))) return null;

  let tool: (typeof metrics)[number] | undefined;
  for (const item of metrics) {
    // A standalone forecast term is for inventory. Give cash its full phrase.
    if (item.name === "get_inventory_forecast" && /\bcash(?: flow)? forecast\b/.test(remaining)) continue;
    const rest = remaining.replace(item.pattern, " ");
    if (rest === remaining) continue;
    if (tool && !(tool.name === "compare_locations" && item.name === "get_sales_summary")) return null;
    tool ??= item;
    remaining = rest;
  }
  if (!tool || remaining.split(/[\s?,.!:;।–—]+/u).some((word) => word && !filler.has(word))) return null;
  if (("subject" in tool) !== (referenceId !== undefined)) return null;
  const period = dates.length ? { from: dates[0]!, to: dates[1]! } : primary;
  if (!tool.dated && (period || isComparison)) return null;
  const compare = tool.name === "compare_locations" ? Boolean(secondary) : isComparison;
  return { name: tool.name, input: { ...(period ? { period } : {}), ...(compare ? { compare } : {}),
    ...(referenceId !== undefined ? { referenceId } : {}) }, ...(driver?.[1] === "sales" ? { related: "compare_locations" } : {}) };
}
