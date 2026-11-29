# Product Demand Tracker — Feature Reference

Branch: `feature/demand-tracker` · Phases 1–6 complete (2026-11-28) · Migrations 0099 + 0100
Per-phase details live in the [phase reports](./): [phase 0](./phase-0-audit-and-architecture.md) · [1](./phase-1-report.md) · [2](./phase-2-report.md) · [3](./phase-3-report.md) · [4](./phase-4-report.md) · [5](./phase-5-report.md) · [6](./phase-6-report.md)

The complete workflow this feature implements:

> Customer Request → Demand Tracking → Owner Review → Purchase Decision →
> Purchase Order → Goods Received → Product Available → Customer Notification →
> Sales Tracking → Profitability Analysis

## The one-paragraph version

Cashiers record what customers ask for with **F9 / the Request button** on the POS (name is the only required field). Repeats aggregate into one canonical demand via a normalized-name key (fuzzy matches are suggestions only — merges are explicit and leave history). Demand levels (New/Potential/High/Very high) are computed from configurable per-business thresholds at read time, never stored. Owners review in the **Demand Tracker** page (dashboard stats, filters, trends), link or create the real product, place an **advisory** purchase order (duplicate-PO proof), and the demand's workflow status flips **automatically inside the receiving transaction** — availability only ever follows real stock. Interested customers get one "your product has arrived" message through the existing comms stack (consent + daily cap inherited). The Analytics tab reports actual profitability from `sale_items.cost_at_sale`, reconciling with the Finance P&L by construction.

## Surfaces

| Surface | Where | Access |
|---|---|---|
| POS quick request | Toolbar button + **F9** hotkey, `QuickRequestDialog` | `demand.request.create` |
| Tracker page | `/demand-tracker` (sidebar, TrendingUp icon) — Dashboard + Analytics tabs | `demand.view` |
| Details drawer | Row click: metrics, workflow actions, merge, link/create product, PO, notify, requests timeline, history, live stock | per-action keys below |
| Settings | Thresholds (potential/high/very-high), owner notifications, stale days | `demand.settings.manage` |

## Permissions (seeded by migration 0099 + rbac catalog)

`demand.view` · `demand.request.create` · `demand.manage` · `demand.purchase.manage` · `demand.notify.manage` · `demand.analytics.view` · `demand.settings.manage`
Role defaults: manager = all 7 · cashier = view + create · accountant = view + analytics. No new subscription entitlement (warranty precedent).

## API (all under `/api/product-demands`, zod-validated, `{ success, data }` envelope)

| Method & path | Permission |
|---|---|
| `POST /requests` | `demand.request.create` |
| `GET /` (list: search, status, level, availability, date window, sort, page) | `demand.view` |
| `GET /suggest?q=` | `demand.request.create` |
| `GET /dashboard` | `demand.view` |
| `GET /settings` / `PATCH /settings` | view / `demand.settings.manage` |
| `GET /:id` (detail: requests, history, live stock, suggestion, supplier hints, trend) | `demand.view` |
| `PATCH /:id/status` | `demand.manage` |
| `POST /:id/merge` | `demand.manage` |
| `POST /:id/link-product` | `demand.manage` |
| `POST /:id/create-product` | `demand.manage` + `products.create` |
| `POST /:id/create-purchase-order` | `demand.purchase.manage` |
| `PATCH /:id/requests/:requestId` | `demand.manage` |
| `POST /:id/notify-customers` | `demand.notify.manage` |
| `GET /analytics` | `demand.analytics.view` |

## Schema (migration 0099 — all business-scoped)

- `product_demands` — canonical item; **unique (business_id, normalized_key)** is the aggregation core; `status` workflow (new → under_review → approved → ordered → partially_received → available; rejected/dismissed terminal, re-openable); metrics maintained from requests; `linked_purchase_id` doubles as the duplicate-PO claim.
- `product_demand_requests` — immutable individual requests (customer nullable = walk-ins with typed contact trail; `interest_status`; `notification_sent_at` notify-once guard; `client_token` duplicate-submission guard).
- `product_demand_status_history` — every workflow change with actor/reason/related purchase.
- `product_demand_settings` — thresholds (CHECK ascending), owner notifications, stale days.
- Migration 0100 — performance indexes: `sale_items (business_id, variant_id)`, `sale_refund_items (sale_item_id)`, `inventory_movements (business_id, variant_id)`.

## Rules worth remembering

1. **Nothing auto-merges, auto-orders, or auto-deletes.** Only exact normalized names aggregate; fuzzy matches surface as suggestions.
2. **Availability follows stock.** Demand status flips inside the receive/resolution transaction (`demandReceiveHook.ts`, leaf module — no import cycles).
3. **One PO per demand.** The `FOR UPDATE` read + `linked_purchase_id` claim inside the PO transaction makes retries 409.
4. **Potential ≠ actual.** Requests/interest are potential; `unitsReceived/unitsSold/revenue/cost/grossProfit` are actual, from `cost_at_sale` + receiving, refund-netted like the reports (revenue nets refunded money; COGS nets refunded units; restock adds cost back to profit).
5. **Trend** = trailing 14 days vs prior 14 days of requests (increasing/decreasing/stable; both empty = steady, no fake arrow).
6. **Notifications inherit the house rules**: in-app via `notifyInTx` (per-day dedupe keys), customer messages via `queueAndSend` (consent, daily cap, provider config, `comm_messages` log, retry sweep). Opt-out marks the request permanently; failed/capped stay retryable.
7. Reuse over duplication: product creation via `addProduct.createProductInTx`, POs via `purchases.createPurchaseInTx` (both refactored into transaction-scoped cores with unchanged public wrappers), suppliers read-only from purchase history (no supplier_products table introduced).

## Tests

`src/test/demandTracker{,Phase2,Phase3,Phase4,Phase5,Phase6}.integration.test.ts` — 43 tests replicating exact user call sequences against the real HTTP app on `ezpos_test` (double-guarded by `INTEGRATION_TESTS=1` + DB-name check). Full backend suite at phase 6 close: 1202 tests, 0 failures.
