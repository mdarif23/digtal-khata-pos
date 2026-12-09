import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DemandDay } from "../src/modules/demandAnalytics/demandAnalytics.calculations.js";
import { forecastHistoryDays } from "../src/modules/demandAnalytics/forecasting.backtest.js";
import { calculateDemandForecast } from "../src/modules/demandAnalytics/forecasting.calculations.js";
import { forecastValidationMetrics } from "./retail-forecast-metrics.js";

const window = 30;
const horizons = [7, 30] as const;
const origins = ["2015-10-25", "2016-01-24", "2016-04-23"];
const rosterDays = 90;
const [directory, output] = process.argv.slice(2);
assert.ok(directory, "Provide an extracted M5 dataset folder.");
const lines = (name: string) => createInterface({ input: createReadStream(join(directory, name)), crlfDelay: Infinity });

const dates: string[] = [];
const weekByDay: string[] = [];
let calendarHeader = true;
for await (const line of lines("calendar.csv")) {
  if (calendarHeader) {
    assert.ok(line.startsWith("date,wm_yr_wk,"));
    calendarHeader = false;
    continue;
  }
  const [date, week] = line.split(",", 2);
  assert.ok(date && week);
  dates.push(date);
  weekByDay.push(week);
}
assert.ok(dates.every((date, index) => index === 0 || Date.parse(date) - Date.parse(dates[index - 1]!) === 86_400_000));
const weeks = new Map([...new Set(weekByDay)].map((week, index) => [week, index]));
const weekIndex = weekByDay.map((week) => weeks.get(week)!);
const originIndices = origins.map((date) => dates.indexOf(date));
const historyLength = Math.max(...horizons.map((horizon) => forecastHistoryDays(window, horizon)));
assert.ok(originIndices.every((index) => index >= historyLength && index + 30 <= 1_941));

const key = (itemId: string, storeId: string) => `${itemId}/${storeId}`;
const listedWeeks = new Map<string, Uint8Array>();
let priceHeader = true;
for await (const line of lines("sell_prices.csv")) {
  if (priceHeader) {
    assert.equal(line, "store_id,item_id,wm_yr_wk,sell_price");
    priceHeader = false;
    continue;
  }
  const [store, item, week, price] = line.split(",");
  assert.ok(store && item && week && Number(price) > 0 && weeks.has(week));
  const id = key(item, store);
  let listing = listedWeeks.get(id);
  if (!listing) {
    listing = new Uint8Array(weeks.size);
    listedWeeks.set(id, listing);
  }
  listing[weeks.get(week)!] = 1;
}

const metrics = forecastValidationMetrics(window);

let seriesCount = 0;
let salesHeader = true;
const stores = new Set<string>();
const distinct = new Set<string>();
const firstNeeded = originIndices[0]! - historyLength;
const endNeeded = originIndices.at(-1)! + 30;
for await (const line of lines("sales_train_evaluation.csv")) {
  const fields = line.split(",");
  if (salesHeader) {
    assert.deepEqual(fields.slice(0, 6), ["id", "item_id", "dept_id", "cat_id", "store_id", "state_id"]);
    assert.ok(fields.slice(6).every((field, index) => field === `d_${index + 1}`));
    assert.equal(fields.length, 1_947);
    salesHeader = false;
    continue;
  }
  const [, item, , category, store] = fields;
  assert.ok(item && category && store && fields.length === 1_947);
  const id = key(item, store);
  assert.ok(!distinct.has(id));
  distinct.add(id);
  stores.add(store);
  seriesCount++;
  const listing = listedWeeks.get(id);
  assert.ok(listing);
  const firstListedWeek = listing.findIndex((entry) => entry > 0);
  const evidence: DemandDay[] = [];
  for (let index = firstNeeded; index < endNeeded; index++) {
    const week = weekIndex[index]!;
    const amount = Number(fields[index + 6]);
    assert.ok(fields[index + 6] !== "" && Number.isSafeInteger(amount) && amount >= 0);
    const availability: DemandDay["availability"] = listing[week] ? "in_stock" :
      week < firstListedWeek ? "before_first_stock" : "unknown";
    assert.ok(availability === "in_stock" || amount === 0, "Found recorded sales without a price listing.");
    const reason = availability === "in_stock" ? "reconciled_stock_and_activity" :
      availability === "before_first_stock" ? "before_first_stock" : "unreconciled_inventory";
    // Weekly listing is the benchmark proxy for exposure. The source has no on-hand ledger.
    evidence.push({ day: dates[index]!, availability, reason, grossUnits: availability === "in_stock" ? amount : null,
      retainedUnits: null, restockedUnits: null, refundUncertain: false });
  }

  for (const origin of originIndices) {
    const offset = origin - firstNeeded;
    if (!evidence.slice(offset - rosterDays, offset).some(({ availability }) => availability === "in_stock")) continue;
    for (const horizon of horizons) {
      const start = offset - forecastHistoryDays(window, horizon);
      const result = calculateDemandForecast(evidence.slice(start, offset), window, horizon);
      const holdout = evidence.slice(offset, offset + horizon);
      assert.equal(holdout.length, horizon);
      const actual = holdout.every(({ availability }) => availability === "in_stock")
        ? holdout.reduce((sum, { grossUnits }) => sum + (grossUnits ?? 0), 0) : null;
      const activity = result.eligibleDays === 0 ? "no-listed-days" :
        result.nonzeroDays / result.eligibleDays <= 0.5 ? "sparse-sales" : "frequent-sales";
      const dimensions = ["all", `category/${category}`, `origin/${dates[origin]}`, `activity/${activity}`,
        `confidence/${result.confidence.level}`];
      metrics.add(horizon, dimensions, result, actual);
    }
  }
}
assert.equal(seriesCount, 30_490);
assert.equal(stores.size, 10);
const report = JSON.stringify({ seriesCount, stores: [...stores].sort(), origins, horizons, window, rosterDays, metrics: metrics.report() }, null, 2);
if (output) await writeFile(output, report + "\n");
else process.stdout.write(report + "\n");
