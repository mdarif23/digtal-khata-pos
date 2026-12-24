import assert from "node:assert/strict";
import { test } from "node:test";
import { backtestCashSales, fitCashSales, forecastEnd, measureErrors, projectCash, shiftDay, timingFromSamples } from "./finance.forecast.calculations.js";

test("daily balances carry through zero-movement days and roll up exactly across months", () => {
  const { daily,monthly } = projectCash("100.00","2026-01-30","2026-02-02",[
    { id:"a",date:"2026-01-30",category:"receivable",direction:"in",amount:"25.15",confidence:"confirmed",reference:"A",basis:"due" },
    { id:"b",date:"2026-02-01",category:"payable",direction:"out",amount:"200.01",confidence:"confirmed",reference:"B",basis:"due" },
  ]);
  assert.deepEqual(daily.map((row) => row.closing),["125.15","125.15","-74.86","-74.86"]);
  assert.deepEqual(monthly.map((row) => [row.month,row.opening,row.net,row.closing]),
    [["2026-01","100.00","25.15","125.15"],["2026-02","125.15","-200.01","-74.86"]]);
  assert.equal(forecastEnd("2024-02-29","12m"),"2025-02-28");
  assert.equal(forecastEnd("2026-12-10","90"),"2027-03-10");
});

test("backtest trains in time order and excludes late postings from earlier folds", () => {
  const start = "2026-01-01";
  const rows = Array.from({ length: 84 },(_,index) => {
    const date = shiftDay(start,index);
    return { date,knownOn: date,amount: new Date(date).getUTCDay() === 1 ? "70.00" : "0.00" };
  });
  const last = rows.at(-1)!.date;
  const late = { date: shiftDay(start,48), knownOn: shiftDay(last,1), amount:"7000.00" };
  const original = backtestCashSales(rows,start,last);
  const corrected = backtestCashSales([...rows,late],start,last);
  assert.equal(original.rows.length,28);
  assert.equal(original.weekday?.mae,"0.00");
  assert.ok(Number(original.baseline?.mae)>0);
  assert.deepEqual(corrected.rows.map((row) => [row.weekday,row.baseline]),original.rows.map((row) => [row.weekday,row.baseline]));
  assert.equal(fitCashSales(rows,start,shiftDay(start,14),shiftDay(start,14)).model,null);
});

test("timing requires observed payments and error ratios handle zero actuals", () => {
  assert.deepEqual(timingFromSamples([0,2,4,8,-2]),{ samples:4,medianDays:null });
  assert.deepEqual(timingFromSamples([8,0,2,4,12]),{ samples:5,medianDays:4 });
  assert.deepEqual(measureErrors([{ predicted:101n,actual:0n }]),{ samples:1,mae:"1.01",bias:"1.01",wapePercent:null });
  assert.equal(measureErrors([{ predicted:33n,actual:38n }])?.bias,"-0.05");
});
