# Phase 5 Report — Analytics & Conversion
# Product Demand Tracker

Branch: `feature/demand-tracker`
Date: 2026-11-28
Status: **IMPLEMENTED AND TESTED** — 5 integration tests verify the analytics against KNOWN fixture economics (receive 10 → sell 4 via the real POS sale → refund 1 restock); full backend suite green; FE build + tsc clean. **No schema changes.**

---

## 1. What this phase delivers

The **Analytics** tab on the Demand Tracker page answers the owner's real questions: *what are customers asking for, where, and did stocking it actually pay?* Potential demand and actual results are always shown side by side — never merged into one number.

## 2. Backend — `GET /api/product-demands/analytics`

Permission `demand.analytics.view` (exposes cost/profit — financial-report audience, same chain as the reports module). Filters: `dateFrom`/`dateTo` (window on request dates and original sale dates), `locationId` (validated via `resolveOptionalLocationParam` — reports convention), `granularity=week|month` (business-local buckets via `getBusinessTimezone`, same tz discipline as the reports).

Response (all business-scoped, one Promise-chain of aggregate queries):

| Section | Contents |
|---|---|
| `totals` | requests, unique products, unique customers, potential quantity, confirmed interest |
| `topProducts` | top 10 demands by windowed request count (with status) |
| `topCategories` / `topBrands` | grouped via the demand's category/brand (windowed) |
| `byLocation` | requests + units per location |
| `timeline` | request buckets (week/month) for the bar chart |
| `workflow` | current funnel: new, under review, **approved-not-ordered**, **ordered-not-received**, partially received, available, rejected, dismissed |
| `conversion` | the demand-to-sales block (below) |

**Conversion definitions (documented, deterministic):**
- `everApproved` = demands ever approved (status approved/ordered/partially received/available); `introduced` = product linked AND goods actually arrived (partially received/available); `introducedRate = introduced / everApproved`.
- `unitsReceived` from the demand's own purchase receiving (`purchase_items.received_quantity` via `linked_purchase_id`).
- `unitsSold / revenue / cost / grossProfit` from **`sale_items.cost_at_sale`** — the same COGS snapshot the Finance P&L posts to the ledger, so demand profitability **reconciles with it by construction**. Refund netting copies the verified reports formulas: revenue nets refunded money; COGS is the cost of units actually kept sold (`SUM(cost_at_sale × (qty − refunded_qty))`, SQL-computed); restocked refunds add their cost back to profit (goods returned to inventory). Refunds attribute to the ORIGINAL sale's window (conversion is product-lifetime, unlike period P&Ls which use refund dates).
- `sellThroughRate = unitsSold / unitsReceived`; `requestToPurchaseRate = distinct interested customers who bought / distinct interested customers` (anonymous walk-ins excluded — no id to match); `requestsBeforeIntroduction` sums the demand's request history.
- `perProduct` — top 10 introduced products with the full economics row.

## 3. Frontend — Analytics tab on `/demand-tracker`

Tab switch (Dashboard | Analytics) on the page header row. The tab renders:
- filter bar (granularity, date range, location — all server-side, keepPreviousData)
- volume stat row
- **Demand → sales conversion** card: introduced rate, request→purchase rate, sell-through, remaining stock, then actual revenue / cost / gross profit / requests-before-introduction — with the explicit note that profit reconciles with the Finance P&L and that requests/interest are POTENTIAL
- **Introduced products** table (requests, received, sold, revenue, cost, profit, left, sell-through)
- most-requested list, weekly/monthly request bars, demand by location, categories + brands, workflow funnel

## 4. Testing (API-flow rule satisfied)

**`src/test/demandTrackerPhase5.integration.test.ts` — 5/5 passing** through the real HTTP app with fixture economics: receive 10 @ cost 40 → sell 4 @ price 100 through `POST /api/sales` → refund 1 with `restock`:
- volume: totals (7 requests, 2 products, 1 customer, 8 potential units), top product (5 requests / 6 units), by-location split (6 vs 1), timeline bucket present
- category grouping (5 requests under the demand's category) + workflow funnel (available = 1, new ≥ 1)
- **conversion: unitsReceived 10, unitsSold 3, revenue 300, cost 120, grossProfit 220 (= 300 − 120 + 40 restocked cost), remainingStock 7, sellThrough 0.3, introducedRate 1, requestToPurchase 1/1** — all asserted exactly
- location filter: volume windowed (1 request), sales side empty, workflow states business-wide
- business isolation (foreign = 0) + invalid params 400

Bugs the flow tests caught before you could: totals grossProfit missed the restock add-back (fixed — the per-product row already had it); the timeline `GROUP BY` broke because the tz bind parameter appeared twice as different placeholders (fixed with positional grouping); Drizzle does not bind JS arrays for `= ANY(...)` (fixed with explicit `IN (…)` lists).

Phases 1–4 suites still green (15/15, 8/8, 7/7, 5/5). Full backend suite: **1199 tests, 0 failures**. Frontend: `vite build` ✓, `tsc --noEmit` clean.

## 5. How to try it (your walkthrough)

1. Demand Tracker → **Analytics** tab.
2. Read the conversion card after running a real cycle: requests (potential) next to units received/sold (actual) and the actual gross profit.
3. Flip granularity Weekly ↔ Monthly; set a date window; filter to one location.
4. Check the funnel card for bottleneck states — e.g. "Approved, not ordered" is your actionable pile.
5. The introduced-products table is the per-product P&L for demand-introduced items.

## 6. Next phase

**Phase 6 — Advanced intelligence + hardening** (final phase): trend indicators (increasing/decreasing/stable per demand), supplier purchasing intelligence panel (price history + lead times read-only), performance pass (indexes/N+1 check), and full multi-location/multi-tenant regression + docs.
