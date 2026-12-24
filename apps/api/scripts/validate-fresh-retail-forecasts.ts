import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { DemandDay } from "../src/modules/demandAnalytics/demandAnalytics.calculations.js";
import { forecastHistoryDays } from "../src/modules/demandAnalytics/forecasting.backtest.js";
import { calculateDemandForecast } from "../src/modules/demandAnalytics/forecasting.calculations.js";
import { forecastValidationMetrics } from "./retail-forecast-metrics.js";

interface SourceSeries {
  city: number;
  store: number;
  product: number;
  dates: string[];
  sales: number[];
  stockout_hours: number[];
}

const [input, output] = process.argv.slice(2);
assert.ok(input, "Provide the extracted FreshRetailNet JSON lines file.");
const window = 30;
const periods = [
  { horizon: 7, first: 90, start: "2024-06-26", end: "2024-07-02" },
  { horizon: 30, first: 60, start: "2024-05-27", end: "2024-06-25" },
] as const;
const expectedDates = Array.from({ length: 97 }, (_, index) =>
  new Date(Date.UTC(2024, 2, 28 + index)).toISOString().slice(0, 10));
const metrics = forecastValidationMetrics(window);
const cities = new Set<number>();
const stores = new Set<number>();
const products = new Set<number>();
const seriesIds = new Set<string>();
let censoredDays = 0;

for await (const line of createInterface({ input: createReadStream(input), crlfDelay: Infinity })) {
  const { dates, sales, stockout_hours: stockoutHours, city, store, product } = JSON.parse(line) as SourceSeries;
  const id = `${store}/${product}`;
  assert.ok(!seriesIds.has(id));
  seriesIds.add(id);
  cities.add(city);
  stores.add(store);
  products.add(product);
  assert.deepEqual(dates, expectedDates);
  assert.equal(sales.length, 97);
  assert.equal(stockoutHours.length, 97);
  const evidence = dates.map((day, index): DemandDay => {
    const hours = stockoutHours[index]!;
    const grossUnits = sales[index]!;
    assert.ok(Number.isInteger(hours) && hours >= 0 && hours <= 16 && Number.isFinite(grossUnits) && grossUnits >= 0);
    censoredDays += Number(hours > 0);
    // One or more unavailable selling hours censors the daily demand observation.
    const availability = hours === 0 ? "in_stock" : hours === 16 ? "stockout" : "partial_stockout";
    const reason = hours === 0 ? "reconciled_stock_and_activity" :
      hours === 16 ? "no_physical_stock" : "physical_stock_reached_zero";
    return { day, availability, reason, grossUnits, retainedUnits: null, restockedUnits: null, refundUncertain: false };
  });
  for (const { horizon, first, start, end } of periods) {
    assert.equal(dates[first], start);
    assert.equal(dates[first + horizon - 1], end);
    const training = evidence.slice(Math.max(0, first - forecastHistoryDays(window, horizon)), first);
    const result = calculateDemandForecast(training, window, horizon);
    const holdout = evidence.slice(first, first + horizon);
    const actual = holdout.every(({ availability }) => availability === "in_stock")
      ? holdout.reduce((total, { grossUnits }) => total + (grossUnits ?? 0), 0) : null;
    metrics.add(horizon, ["all", `confidence/${result.confidence.level}`,
      result.stockoutDays > 0 ? "training/had-stockouts" : "training/fully-in-stock"], result, actual);
  }
}

assert.equal(seriesIds.size, 50_000);
assert.equal(cities.size, 18);
assert.equal(stores.size, 898);
const report = JSON.stringify({ seriesCount: seriesIds.size, cities: cities.size, stores: stores.size,
  products: products.size, observations: seriesIds.size * expectedDates.length, censoredDays, window, periods,
  metrics: metrics.report() }, null, 2);
if (output) await writeFile(output, report + "\n");
else process.stdout.write(report + "\n");
