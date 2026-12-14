# Inventory Intelligence

Open **Inventory Intelligence** in the POS to review demand, projected stockouts and replenishment by location. Each variant opens its sales evidence, daily projection, inbound supply and planning adjustments. **Purchase Planning** compares suppliers, builds budget scenarios and reviews a purchase draft. **Jobs and alerts** shows active conditions and the run history for the selected location.

## Forecast and inventory calculations

- The business timezone defines the day boundary. Forecast training ends at the last completed local day. A verified in-stock operating day with no sales contributes zero. A stockout, partial stockout, unresolved sale quantity or unknown operating status leaves the day unobserved. Gross demand, retained sales after refunds and physical restocks are reported separately.
- The moving average uses eligible units divided by eligible days. The naive method uses the latest eligible day. A weighted moving average gives newer calendar positions higher weights. Exponential smoothing updates the prior level by `alpha × (observed units − prior level)`.
- The statistical forecast defaults to the moving average over the last 30 completed local days. An explicit history-window selection uses that window for the average. The variant's **Compare forecast models** panel shows the alternative estimates and their historical accuracy when the evidence supports them.
- Weekly seasonality averages matching weekdays with at least eight calendar weeks of history and six eligible observations per weekday. The intermittent SBA method smooths positive sale sizes and intervals, then applies the `(1 − alpha / 2)` correction to their ratio. SBA requires at least 30 complete days with four or more positive sale days and sales on at most half the days.
- Models use older rolling periods for calibration and later complete periods for evaluation. MAE measures average absolute period error. WAPE divides total absolute error by total actual demand and is unavailable when actual demand is zero. Confidence also considers eligible-day coverage, recent evidence, variation and bias. Incomplete evidence yields low confidence or an unavailable forecast.
- Seasonal events and authorized overrides apply to dated forecasts. Launch assumptions can supply a starting estimate and safety stock until the variant has enough reliable history. Estimates retain the statistical result for comparison. Customer interest from Product Demand Tracker remains a separate signal.
- Inventory projections start with reconciled sellable stock after reservation holds. Confirmed, dated inbound stock enters at the start of the arrival day. Daily demand consumes eligible lots in earliest-expiry order. Replenishment uses demand over lead time plus the review period, safety stock and scheduled inbound supply, then applies purchase-unit rounding and order limits.
- Stock balancing protects source demand and safety stock, checks lot expiry and serial reconciliation, accounts for pending transfers, and passes eligible quantities to the existing transfer draft workflow.

## Access and purchasing

| Action | Required access |
| --- | --- |
| View forecasts and stockout alerts | Inventory reports and access to the selected location |
| View recalculated replenishment, supplier delays and purchasing summaries | Inventory reports, purchase viewing and location access |
| Change forecast assumptions, events and overrides | Inventory reports, forecast override permission, location access and write access |
| Review a stock transfer recommendation | Inventory reports, transfer permission and access to both locations |
| Approve reviewed supplier orders | Inventory reports, purchase viewing, create and edit permissions, location access and write access |
| Start a location refresh or change business job settings | Inventory reports, settings edit permission, location access and write access |

The planner totals merchandise using existing purchase rounding. A signed draft expires after 15 minutes. Approval rechecks the reviewed evidence and writes one unsent purchase order per supplier through the existing purchase workflow. Repeated approval returns the original orders while the draft token is valid. The server owns the permission, location, price, stock and budget checks. CSV export uses the existing inventory export gate and encodes text cells to prevent spreadsheet formula execution.

## Jobs, monitoring and persistence

The existing scheduler checks four six-hour slots per business-local day. PostgreSQL locks serialize refreshes per location. Unfinished or failed slots retry on subsequent scheduler ticks with backoff. **Jobs and alerts** distinguishes completed, failed, running and interrupted jobs. The recorded forecast refresh timestamp is separate from the live inventory calculation timestamp.

Stockout, replenishment and supplier-delay alerts use stable condition fingerprints and a configurable cooldown. Daily purchasing summaries report the current location counts. Weekly summaries report how many days were measured and the previous week's peak daily counts. Both appear in the existing in-app notification center.

The dashboard requests up to 25 distinct variants per location with `POST /api/inventory-intelligence/forecast-summary`. It uses a shared history read and returns compact rows. Daily timelines and backtest details remain in the existing variant endpoints. The POS can fall back to the individual endpoints when an older backend returns a route-level 404. Scheduled forecast estimates use a bounded in-process cache. Alerts, settings and audit history persist in existing tables.

## Release verification

Before a future rollout, review [the deployment runbook](DEPLOYMENT.md) and verify that the target already has the existing Inventory Health monitoring and purchase workflow migrations. Phase 8 adds no schema migration. Allow outstanding purchase drafts to expire before replacing the backend because this release separates the draft signing key from the access-token key.

Use an isolated database for test runs. Apply the repository's existing migrations to the fixture, run the backend unit and integration suite, then run the POS unit suite and production build. In the built POS, verify the same forecast and stockout date in the dashboard and detail view, switch location as restricted staff, export a page, review a purchase draft, and confirm a forecast refresh appears in the job history. Use fixture accounts and prevent external delivery during verification.

At rollout review, distinguish a measured forecast from an estimate withheld for insufficient evidence. Check location job history, batch response latency and the percentage of variants with a forecast before treating aggregate demand or purchasing recommendations as representative.

## Phase 8 validation

The synthetic benchmark used one location, 25 variants and 120 days of recorded POS sales in disposable PostgreSQL. Across three timed iterations, the median forecast fetch took 185 ms through the summary route and 235 ms through the individual detail route with four concurrent requests. The JSON response totals were 21,191 bytes and 107,566 bytes respectively, an 80% reduction. The measured times describe a loopback fixture and depend on catalog size, sales history and the number of locations on the page.

The read-only local check covered three stocked variants at one location, using a 30-day observation window with both 7-day and 30-day horizons. All three had insufficient eligible history. There was no holdout accuracy estimate from that database.

The following synthetic series had three complete holdout periods each. MAE is in units per forecast period.

| Demand series | Selected method | Selected MAE | Moving-average MAE | WAPE | Confidence |
| --- | --- | ---: | ---: | ---: | --- |
| Constant | Moving average | 0.00 | 0.00 | 0.0% | Medium |
| Weekly pattern | Weekly seasonal | 0.00 | 1.27 | 0.0% | Medium |
| Rising trend | Naive | 17.50 | 51.33 | 4.5% | Medium |
| Intermittent | SBA | 4.87 | 5.33 | 17.4% | Low |
| Sudden increase in the holdout | Moving average | 88.67 | 88.67 | 86.4% | Low |

Use representative business histories to estimate forecast coverage and accuracy before rollout. The synthetic series exercise model selection and failure signals.

The [retail forecast validation report](inventory-intelligence-validation.md) records the subsequent holdout results on Walmart M5 and stockout-annotated FreshRetailNet sales.

### Phase 8 code and test changes

| Area | Files |
| --- | --- |
| New API service | `forecastSummary.service.ts` |
| Batch reads and shared forecast refresh | `demandAnalytics.routes.ts`, `demandAnalytics.query.ts`, `demandAnalytics.salesSql.ts`, `demandAnalytics.service.ts`, `forecastPlanning.store.ts`, `replenishment.query.ts`, `forecastJobs.service.ts` |
| Confidence and purchase approval | `forecasting.calculations.ts`, `purchasePlanning.service.ts` |
| POS dashboard, purchase review and CSV | `inventoryIntelligence.api.ts`, `inventoryIntelligence.presentation.ts`, `PurchasePlanningPage.tsx`, `reportUtils.ts` |
| Regression tests | `advancedDemandPlanning.integration.test.ts`, `forecastJobs.integration.test.ts`, `reorderPlanning.integration.test.ts`, `phase2Comms.integration.test.ts`, `InventoryIntelligencePage.test.tsx`, `PurchasePlanningPage.test.tsx`, and the new `reportUtils.test.ts` |

The regression cases cover branch scope, purchase-data filtering, batch bounds, parity with the detail projection, reuse of refreshed forecasts, the older-backend fallback, expired purchase drafts, and CSV safety. The reorder fixture now uses the ID returned from creation when it assigns a purchase to a branch. The receipt integration waits for post-commit delivery before asserting that a single receipt was sent.

Final local checks passed for the backend build, 1,339 backend regression tests and eight cloud/LAN topology tests. The backend run skipped one test. All 468 POS tests and the POS production build passed. Chromium verified the batched dashboard, branch filters, CSV export, variant charts, job monitoring and mobile layout. Both production lockfile audits returned zero advisories. The POS-wide TypeScript check still reports 149 existing errors. The checked Phase 8 paths reported zero. Deployment and schema changes were outside this run.

### Final refresh-to-approval check

Chromium ran the built POS against the real backend and a disposable PostgreSQL database. A manual refresh produced a 300-unit, 30-day moving-average forecast and raised both stockout and replenishment alerts. Purchase Planning compared two suppliers. Approval rejected a draft used at another branch and a draft whose supplier quote had changed. Reviewing the updated draft and approving it created one order for 140 units at BDT 1,820, leaving BDT 30 in the budget. The purchase list opened the matching order. Replaying approval returned the same order with one audit entry. The order remained unsent, unpaid and unreceived.

The verification database was removed after the run. Merchant-specific accuracy validation and approval of a future rollout remain open.
