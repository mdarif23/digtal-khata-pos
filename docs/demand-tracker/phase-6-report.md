# Phase 6 Report — Advanced Intelligence & Hardening (FINAL)
# Product Demand Tracker

Branch: `feature/demand-tracker`
Date: 2026-11-28
Status: **IMPLEMENTED AND TESTED — PROGRAM COMPLETE.** 3 integration tests for the new intelligence; full backend suite **1202 tests, 0 failures**; FE build + tsc clean.

---

## 1. What this phase delivers

1. **Trend indicators** — every demand shows Rising ↑ / Steady → / Cooling ↓ computed from the trailing 14 days of requests vs the prior 14 (strict inequality, both-empty = steady, no fake signal). Shown on the tracker table and in the details drawer. Read-time computation over the `(demand_id, created_at)` index — one page of rows per query, no stored state to rot.
2. **Supplier purchasing intelligence** — the drawer's supplier panel now includes a per-supplier **price history series** (last 5 received unit costs, oldest → newest) next to last price and lead time. Costs come from `inventory_batches.purchase_price` — the per-RECEIVING-SESSION cost — not the PO order line, so partial receives at different prices read correctly. Read-only, derived from purchase history; no supplier_products table introduced.
3. **Performance pass (migration 0100)** — the analytics/conversion queries filtered hot tables by columns that only had business-level indexes. Added: `sale_items (business_id, variant_id)`, `sale_refund_items (sale_item_id)`, `inventory_movements (business_id, variant_id)`. Strictly additive; journal + drizzle schema files updated in lockstep.
4. **Full regression** — all 6 demand suites (43 tests) + the entire backend suite green; frontend gates green.
5. **Consolidated docs** — [feature-reference.md](./feature-reference.md): surfaces, permissions, API map, schema, the seven rules worth remembering, test inventory.

## 2. Implementation notes

- **Migration 0100 applied to BOTH databases** and verified by querying `pg_indexes`. Worth recording: `drizzle-kit migrate` hit its **documented silent no-op failure mode on ezPosMain** (bookkeeping untouched, DDL skipped) — caught by verifying indexes rather than trusting the "applied successfully" message; the reliable `scripts/apply-migration.mjs` path fixed both DDL and bookkeeping (101/101 on both DBs). This is the second time the script's header warning has proven true — verify DDL after every migrate.
- Trend windows are a documented v1 constant (`TREND_WINDOW_DAYS = 14`, `computeDemandTrend` pure function) — moving them to settings later is a small change.
- The supplier hints rewrite assembles per-supplier rows in JS from one bounded query (60 batches max) instead of correlated subqueries — one round trip, and the price series falls out naturally.

## 3. Testing

**`src/test/demandTrackerPhase6.integration.test.ts` — 3/3 passing:**
1. Trend: 2 old + 2 today = steady → 2 more today = increasing → all-old demand = decreasing; the list carries the same trend per row.
2. Supplier price history: one PO received in three sessions at ৳40/৳50/৳45 → `priceHistory = [40, 50, 45]` (oldest → newest), `lastPurchasePrice 45`, `totalReceived 15`. (First draft wrongly created three POs — the phase-3 claim guard correctly refused; restructured to partial receives, which also exercises multi-session receiving.)
3. Hardening: the three 0100 indexes exist.

Full backend suite: **1202 tests, 0 failures** (`INTEGRATION_TESTS=1`, `ezpos_test`). Frontend: `vite build` ✓, `tsc --noEmit` clean.

## 4. Program wrap-up (all 6 phases)

| Phase | Deliverable | Commit |
|---|---|---|
| 0 | Read-only audit + architecture | `175b5e29` |
| 1 | Quick demand recording (F9 dialog, aggregation, classification) | `3346c262` |
| 2 | Dashboard, merge, thresholds, owner notifications | `e29194e7` |
| 3 | Product & purchase integration, receive-driven availability | `21c9973f` |
| 4 | Customer notifications via comms | `11f96780` |
| 5 | Analytics + actual profitability | `c84171f7` |
| 6 | Trends, supplier intelligence, performance, docs | this commit |

Migrations: **0099** (4 tables + permissions) + **0100** (3 indexes), both applied to `ezPosMain` and `ezpos_test`. No existing table altered anywhere in the program. Pushes remain yours (flagged GitHub account).

## 5. Known limitations (honest list)

- Trend window is a constant, not configurable (settings field can be added on request).
- In-app notifications are business-wide (no per-role targeting) — per-user mute exists; the per-day dedupe throttles.
- "Reserved" interest state omitted (no counter-reservation workflow in ezPos).
- Anonymous interested customers can't participate in request→purchase conversion (no id to match purchases against).
- No notification retention job (pre-existing house-wide state, unchanged).

## 6. How to try the new bits (your walkthrough)

1. Tracker table: the new **Trend** column (Rising/Steady/Cooling) — record a burst of requests today on an old demand and watch it flip to Rising.
2. Open an introduced demand → drawer supplier panel: **prices: ৳40 → ৳50 → ৳45** after multi-price partial receives.
3. Everything else unchanged — full regression green.
