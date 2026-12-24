# Phase 1 Report — Quick Demand Recording
# Product Demand Tracker

Branch: `feature/demand-tracker`
Date: 2026-11-28
Status: **IMPLEMENTED AND TESTED** — backend integration tests replicate the exact call sequences before user walkthrough; migration applied to both databases.

---

## 1. What this phase delivers

A cashier can record a product a customer asked for **directly from the POS screen** in 5–10 seconds: toolbar button (or **F9**) → dialog → product name → save. The same product requested again (even with messy spellings) aggregates into ONE demand. The server classifies availability against the real catalog and stock, suggests near-match demands without ever auto-merging them, and returns the demand's level from the configurable thresholds.

Scope is exactly Phase 1 of the approved plan ([phase-0-audit-and-architecture.md](./phase-0-audit-and-architecture.md) §16): recording + aggregation + classification + suggestions + the POS dialog. Dashboard, merge, product/purchase integration, notifications, analytics come in later phases.

## 2. Migration 0099 (applied — stated explicitly, never automatic)

`ezPosBackend/drizzle/0099_product_demand_tracker.sql` + `_journal.json` entry (idx 99):

- **4 new tables**: `product_demands` (canonical, unique `(business_id, normalized_key)`), `product_demand_requests` (immutable individual requests, nullable customer + client-token idempotency), `product_demand_status_history` (every workflow change), `product_demand_settings` (thresholds 2/3/5, CHECK-enforced ordering).
- **7 permission keys** (`demand.view`, `demand.request.create`, `demand.manage`, `demand.purchase.manage`, `demand.notify.manage`, `demand.analytics.view`, `demand.settings.manage`) + role analogy backfills (sales.view holders → view+create; purchases.create holders → manage keys; reports.financial.view holders → analytics).
- **No existing table is altered.** Rollback = 4 DROPs + permission cleanup (header of the migration file).

Application record:
- **ezPosMain** (dev DB from `.env`): `npm run db:migrate` — verified: 4 tables + 7 permissions + backfills present (backfill counts: view/request.create = 124 roles, manage keys = 62, analytics = 62).
- **ezpos_test** (suite DB): applied via `scripts/apply-migration.mjs`, which surfaced that the test DB was **5 migrations behind** (0095–0098 from Bundle & Combo were never applied there). Applied 0095 → 0096 → 0097 → 0098 → 0099 in order, statement-level, all clean; bookkeeping now 100/100.

## 3. Backend (module `ezPosBackend/src/modules/demandTracker/`)

| File | Purpose |
|---|---|
| `demand.schemas.ts` | Zod contracts incl. later-phase bodies (merge/link/create-product/PO/settings) so endpoint shapes never change |
| `demandMatching.ts` | `normalizeDemandKey` (NFKC + lowercase + punctuation-strip + whitespace-collapse — Bangla folds correctly) + Dice-bigram `rankCandidates` (suggestions only, no dependency added) |
| `demandClassification.ts` | Catalog lookup (bounded ILIKE) + stock split here/elsewhere → `catalog_missing | out_of_stock_here | unavailable_here | inactive | in_stock_here` |
| `demand.service.ts` | `createDemandRequest` — upsert-lock aggregation (`ON CONFLICT (business, normalized_key) DO UPDATE`, `xmax = 0` distinguishes insert vs aggregate), client-token replay, rejected/dismissed re-open on fresh interest, metrics recompute, level computation; `listDemands` (server pagination); `suggestDemandNames` |
| `demandWorkflow.service.ts` | Explicit transition map + history + audit (`new → under_review → approved → ordered → partially_received → available`; terminal `rejected | dismissed`; re-open allowed) |
| `demand.controller.ts` / `demand.routes.ts` | Warranty-style chains; `POST /api/product-demands/requests` (location-pinned), `GET /api/product-demands`, `GET /api/product-demands/suggest`, `PATCH /api/product-demands/:id/status` |

Wiring: `src/db/schema/productDemands.ts` (schema), `src/rbac/permissions.ts` (catalog + role defaults: manager = all 7, cashier = view+create, accountant = view+analytics), `src/app.ts` (mount).

## 4. Frontend (feature `apps/web-pos/src/features/demand-tracker/`)

| File | Purpose |
|---|---|
| `components/QuickRequestDialog.tsx` | 5-second dialog: name (only required field), quantity, budget, optional customer (cached Combobox), interest select, notes. Suggestions combine previously-requested demands (server, debounced ≥2 chars) + in-catalog products (client cache). idempotency token per dialog session. `data-hotkey-ignore` |
| `components/QuickRequestToolbarButton.tsx` | POS toolbar entry; F9 hotkey subscription gated by `demand.request.create` (client-side UX check; backend re-verifies) |
| `api/demand.api.ts` / `hooks/useDemand.ts` / `types/demand.types.ts` | Envelope-typed API, `demandKeys` factory + mutations (invalidate feature root), local debounce |
| POS wiring | `PosPage.tsx` toolbar cluster (one line), `hotkeyBus.ts` (`customer-request` action), `PosHotkeyManager.tsx` (F9), `SHORTCUT_GROUPS` cheatsheet entry |
| i18n | `en/pos.json` + `bn/pos.json` — full `demand` section + hotkey labels (Bangla translations included) |

The dialog never touches cart state — checkout is untouched (master prompt rule 8).

## 5. Testing (API-flow rule satisfied)

**`ezPosBackend/src/test/demandTracker.integration.test.ts` — 15/15 passing** against `ezpos_test` through the real HTTP app: name-only request → level `new`; case/whitespace/punctuation variants aggregate → `potential` → `high`; near-match stays separate + returned as suggestion; `very_high` at 5; transition walk + invalid jump 400; dismiss → fresh interest re-opens; client-token replay returns the original request; 5 concurrent same-name requests → ONE demand, all requests kept (upsert lock); classification of in_stock_here / out_of_stock_here / unavailable_here (per-location) / inactive / catalog_missing against real products + stock; unique customers vs anonymous walk-ins; suggest endpoint; list pagination/filter/sort; business isolation (foreign demand 404); validation 400s.

Full backend regression suite + frontend build/tsc: see §7.

## 6. Deviations from the approved plan (all small, flagged for review)

1. **Hotkey is F9, not Ctrl/Cmd+D** — the hotkey manager's documented rule avoids browser-reserved combos (Ctrl+D = bookmark); F9 continues the F1–F8 muscle-memory pattern and was free.
2. **`purchase_pending` status dropped** — `approved` already means "decision made, awaiting PO"; PO creation moves `approved → ordered`. One fewer state to explain; dashboard stat "approved for purchasing" = approved & not yet ordered.
3. **`client_token` column added** to `product_demand_requests` (unique per business, NULLs distinct) — the master prompt demands duplicate-submission prevention and a test for it; this makes replay idempotent server-side, not just client-side.

## 7. Gates

| Gate | Result |
|---|---|
| Backend `tsc --noEmit` | clean |
| New integration suite | 15/15 pass |
| Full backend suite (`INTEGRATION_TESTS=1`, `ezpos_test`) | **1174 tests, 0 failures** (1173 pass + 1 suite-level accounting; exit 0). First run had 1 failure — a test-isolation bug in my own suite (SKU lookup not business-scoped on the shared test DB), fixed and re-verified |
| Frontend `vite build` | ✓ built (44.9s) |
| Frontend `tsc --noEmit` | clean (pre-existing tsconfig deprecation note only) |
| Frontend vitest | 389/394 passed when run concurrently with the backend suite — all 5 failures were load-induced timeouts; the 5 affected files (incl. both terminalBinding files) pass 16/16 in isolation. No FE regressions |

## 8. How to try it (your walkthrough)

1. Start the backend + POS as usual.
2. On the POS screen: press **F9** (or click **Request** in the toolbar).
3. Type a product the shop doesn't have — e.g. "Scientific Calculator" — press Record request. Toast confirms.
4. Do it again with messy spelling ("scientific calculator!") — the toast says "now has 2 customer requests" (level Potential).
5. Pick a customer + "Notify when available" for extra credit; walk-in requests work with no customer.
6. Existing-product check: type the name of something you DO have in stock — the suggestion chip shows "in catalog — ৳price"; recording still works and the demand is classified `in_stock_here`.
7. Data lives in `product_demands` / `product_demand_requests` — the dashboard (phase 2) will visualize it; for now `GET /api/product-demands` returns the list.

## 9. Next phase

**Phase 2 — Demand dashboard**: full list page + filters, dashboard stat cards, details drawer (requests timeline + status history), merge duplicates, settings UI (thresholds), owner high-demand/stale notifications via `notifyInTx` dedupe keys. The list endpoint and key factory already exist for it.
