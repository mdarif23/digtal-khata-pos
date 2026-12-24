import { readFile, writeFile } from "node:fs/promises";
import { eligibleDemand, type DemandDay } from "../src/modules/demandAnalytics/demandAnalytics.calculations.js";
import { forecastHistoryDays } from "../src/modules/demandAnalytics/forecasting.backtest.js";
import { calculateDemandForecast } from "../src/modules/demandAnalytics/forecasting.calculations.js";
import { parseCsv } from "../src/modules/productImport/fileParser.service.js";
import { forecastValidationMetrics } from "./retail-forecast-metrics.js";

const fields = ["merchant_key", "location_key", "variant_key", "local_date",
  "gross_units_sold", "availability", "unit_of_measure"] as const;
const window = 30;
const horizons = [7, 30] as const;
const dayMs = 86_400_000;
const reasons = {
  in_stock: "reconciled_stock_and_activity",
  stockout: "no_physical_stock",
  partial_stockout: "physical_stock_reached_zero",
  unknown: "unreconciled_inventory",
  before_first_stock: "before_first_stock",
} as const satisfies Record<DemandDay["availability"], DemandDay["reason"]>;

function dateLabel(day: number) {
  return new Date(day * dayMs).toISOString().slice(0, 10);
}

function makeDay(day: string, availability: DemandDay["availability"], grossUnits: number | null): DemandDay {
  return { day, availability, reason: reasons[availability], grossUnits, retainedUnits: null,
    restockedUnits: null, refundUncertain: false };
}

interface Site {
  first: number;
  last: number;
  variants: Map<string, { unit: string; days: Map<number, DemandDay> }>;
}

const [input, output] = process.argv.slice(2);
if (!input) throw new Error("Provide the anonymized merchant CSV and an optional JSON output path.");

const rows = parseCsv(await readFile(input, "utf8"), true);
const header = rows.shift()?.map((value) => value.trim().toLowerCase()) ?? [];
if (header.length !== fields.length || new Set(header).size !== fields.length || fields.some((field) => !header.includes(field))) {
  throw new Error(`Use the agreed anonymized headers: ${fields.join(", ")}.`);
}
const columns = fields.map((field) => header.indexOf(field));
const merchants = new Set<string>();
const sites = new Map<string, Site>();
const units = new Set<string>();
let records = 0;
let missingInStockSales = 0;
for (const [index, row] of rows.entries()) {
  if (row.every((value) => value.trim() === "")) continue;
  const fail = (problem: string): never => { throw new Error(`CSV record ${index + 2} has ${problem}.`); };
  if (row.length !== header.length) fail("the wrong number of fields");
  const [merchant, location, variant, date, sales, rawAvailability, unit] = columns.map((column) => row[column]!.trim());
  if (!merchant || !location || !variant || !unit) fail("a blank merchant, location, variant, or unit key");
  const parsed = date && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date) ? Date.parse(date) / dayMs : NaN;
  if (!Number.isInteger(parsed) || dateLabel(parsed) !== date) fail("an invalid local date");
  const amount = sales === "" ? null : sales && /^(?:[0-9]+(?:[.][0-9]*)?|[.][0-9]+)$/.test(sales) ? Number(sales) : NaN;
  if (amount !== null && !Number.isFinite(amount)) fail("an invalid gross sales quantity");
  if (!rawAvailability || !Object.hasOwn(reasons, rawAvailability)) fail("an unknown availability value");
  const availability = rawAvailability as DemandDay["availability"];
  if (availability === "in_stock" && amount === null) missingInStockSales++;
  const key = JSON.stringify([merchant, location]);
  const site: Site = sites.get(key) ?? { first: parsed, last: parsed, variants: new Map() };
  const series = site.variants.get(variant!) ?? { unit: unit!, days: new Map() };
  if (series.unit !== unit) fail("an inconsistent unit for this variant");
  if (series.days.has(parsed)) fail("a duplicate product and location day");
  series.days.set(parsed, makeDay(date!, availability === "in_stock" && amount === null ? "unknown" : availability, amount));
  site.variants.set(variant!, series);
  site.first = Math.min(site.first, parsed);
  site.last = Math.max(site.last, parsed);
  sites.set(key, site);
  merchants.add(merchant!);
  units.add(unit!);
  records++;
}
if (!records) throw new Error("The anonymized export has no data rows.");

const metrics = forecastValidationMetrics(window);
const source = { records, merchants: merchants.size, locations: sites.size, variants: 0, missingInStockSales };
const evaluation = [];
for (const horizon of horizons) {
  const evaluatedLocations = new Set<Site>();
  const origins = new Set<number>();
  for (const site of sites.values()) {
    for (let block = 1; block <= 3; block++) {
      const origin = site.last + 1 - block * horizon;
      if (origin - site.first < window) continue;
      for (const { unit, days } of site.variants.values()) {
        const onRoster = Array.from({ length: 90 }, (_, offset) => days.get(origin - offset - 1))
          .some((day) => day && day.availability !== "before_first_stock");
        if (!onRoster) continue;
        const historyLength = Math.min(forecastHistoryDays(window, horizon), origin - site.first);
        const history = Array.from({ length: historyLength }, (_, offset) => {
          const day = origin - historyLength + offset;
          return days.get(day) ?? makeDay(dateLabel(day), "unknown", null);
        });
        const result = calculateDemandForecast(history, window, horizon);
        const actuals = Array.from({ length: horizon }, (_, offset) => {
          const day = days.get(origin + offset);
          return day ? eligibleDemand(day) : null;
        });
        const actual = actuals.some((value) => value === null) ? null :
          actuals.reduce<number>((sum, value) => sum + (value ?? 0), 0);
        metrics.add(horizon, ["all", `unit/${unit}`], result, actual);
        evaluatedLocations.add(site);
        origins.add(origin);
      }
    }
  }
  evaluation.push({ horizon, evaluatedLocations: evaluatedLocations.size, origins: [...origins].sort((a, b) => a - b).map(dateLabel) });
}
source.variants = [...sites.values()].reduce((sum, site) => sum + site.variants.size, 0);
const scores = metrics.report();
if (units.size > 1) {
  for (const horizon of horizons) {
    const overall = scores[`${horizon}/all`];
    if (overall) {
      for (const field of ["wape", "bias", "mae", "movingAverageWape", "formerAutomaticWape", "scoredUnitShare"] as const) overall[field] = null;
    }
  }
}
const report = JSON.stringify({ source, evaluation, scores }, null, 2) + "\n";
if (output) await writeFile(output, report);
else process.stdout.write(report);
