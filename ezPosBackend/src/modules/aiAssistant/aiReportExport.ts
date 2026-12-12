import { Buffer } from "node:buffer";
import { toCsv } from "../exports/exports.service.js";
import type { businessAnswerSchema } from "./aiBusinessTools.js";
import type { z } from "zod";

type Evidence = z.output<typeof businessAnswerSchema>;
const header = ["Metric", "Version", "Source", "Location scope", "Period", "From", "To", "As of", "Currency", "Row", "Field", "Value"];

function evidenceRows(results: Evidence[]) {
  const rows = results.flatMap((result) => (["current", "comparison"] as const).flatMap((key) => {
    const measure = result[key];
    if (!measure || measure.status !== "available") return [];
    const period = key === "current" ? result.period : result.comparisonPeriod;
    const scope = result.scope.kind === "business" ? "business" : result.scope.ids.join(" ");
    const fields = (label: string, values: Record<string, unknown>) => Object.entries(values).map(([field, value]) =>
      [result.metric, result.version, result.report, scope, key, period?.from, period?.to, result.asOf, result.currency, label, field, value]);
    return [...fields("Total", { ...measure.values, ...measure.facts }),
      ...(measure.rows ?? []).flatMap((row) => fields(row.label, { ...row.values, ...row.facts }))];
  }));
  return rows;
}

export async function exportAssistantReport(results: Evidence[], format: "csv" | "xlsx"):
  Promise<{ filename: string; contentType: string; body: string | Buffer }> {
  const rows = evidenceRows(results);
  if (format === "csv") return toCsv("ezpos-assistant-report", header, rows);
  const { default: ExcelJS } = await import("exceljs-community");
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Report evidence");
  sheet.addRow(header).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  for (const row of rows) {
    // Explicit string cells prevent report labels and values from becoming formulas.
    sheet.addRow(row.map((value) => typeof value === "number" ? value : String(value ?? "")));
  }
  return { filename: "ezpos-assistant-report.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    body: Buffer.from(await workbook.xlsx.writeBuffer()) };
}

export function readScenarioSalesChange(question: string) {
  const match = /^what (?:happens if|if) sales (increase|rise|decrease|fall|drop) by (\d{1,3})%\??$/i.exec(question.trim());
  if (!match) return undefined;
  const amount = Number(match[2]) * (/^(increase|rise)$/i.test(match[1]!) ? 1 : -1);
  return amount >= -100 && amount <= 500 ? amount : undefined;
}
