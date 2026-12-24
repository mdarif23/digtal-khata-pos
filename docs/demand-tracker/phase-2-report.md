# Phase 2 Report — Demand Dashboard
# Product Demand Tracker

Branch: `feature/demand-tracker`
Date: 2026-11-28
Status: **IMPLEMENTED AND TESTED** — 8 new integration tests replicate the owner's exact flows; full backend suite green; FE build + tsc clean. **No schema changes this phase** (migration 0099 already carried everything).

---

## 1. What this phase delivers

The owner opens **Demand Tracker** in the sidebar and sees every requested product with how hard customers are asking for it — then acts: reviews, approves/rejects/dismisses, merges duplicates, and tunes the thresholds that define "high demand". The owner also gets notified (in-app, existing notification center) when a demand crosses High / Very high and when demands sit undecided too long.

Scope = Phase 2 of the approved plan: full list + filters, dashboard stats, details drawer, merge, settings, owner notifications.

## 2. Backend additions (`ezPosBackend/src/modules/demandTracker/`)

| Endpoint | Permission | Purpose |
|---|---|---|
| `GET /api/product-demands/dashboard` | `demand.view` | Stat cards: total requests, requested products, unique customers (accurate DISTINCT across live demands), high demand, awaiting review, approved, ordered, partially received, available |
| `GET /api/product-demands/:id` | `demand.view` | Detail: metrics + computed level, requests timeline (customer name/phone, location, recorder, interest, budget, notes — latest 50 + total), status history (latest 30 with actor), **live per-location stock** for the linked variant (null while unlinked) |
| `POST /api/product-demands/:id/merge` | `demand.manage` | Fold a duplicate into a survivor: requests MOVE (`demand_id` repointed, originals + timestamps preserved), source keeps history with a `merged` history row + `merged_into_id`, target metrics recomputed, audit `demand.merged`. Guards: self-merge 400, already-merged 400, foreign 404 |
| `GET /api/product-demands/settings` | `demand.view` | Thresholds + notification prefs (auto-creates defaults 2/3/5) |
| `PATCH /api/product-demands/settings` | `demand.settings.manage` | Update thresholds (zod refine: ascending), stale days, owner-notification toggle; audited |

**List upgrades** (same endpoint): `level` filter (computed in SQL from the business's thresholds — the filter always agrees with the displayed badges), `availability` filter, `dateFrom`/`dateTo` window over last request, `locationsCount` per row (distinct requesting locations).

**Owner notifications** — entirely on the existing infrastructure (`notifyInTx` + SSE, no new tables):
- New `product_demand` kind in the `NotificationKind` union.
- **Level crossing:** when a request pushes a demand into High (warning) / Very high (critical), one notification per level **per day** (per-day dedupe key `demand.level:{id}:{level}`), gated by `ownerNotificationsEnabled`.
- **Stale review:** `runDemandStaleSweep()` registered in the scheduler — demands sitting in new/under_review past the business's `staleReviewDays` (default 7, 0 = off) get one reminder per day (`demand.stale:{id}`).

## 3. Frontend (`apps/web-pos/src/features/demand-tracker/`)

| Piece | File(s) |
|---|---|
| Page `/demand-tracker` (lazy, `RequirePermission demand.view`) + top-level sidebar item (TrendingUp icon, after Products) | `pages/DemandTrackerPage.tsx`, `routes/AppRoutes.tsx`, `config/navigation.ts` |
| 8 stat cards | same page (`useDemandDashboard`) |
| Filters: search, status, level, availability, sort — all server-side | same page + `demand-format.ts` option maps |
| Server-paginated table (TanStack v9, warranty pattern) with level/status badges, locations, first→last window, max budget; row opens drawer | `components/table/*` |
| Details drawer (Sheet): level + status badges, 6 metric tiles, workflow action buttons per the transition map (with optional reason → history), Merge… button, live stock block, requests timeline, status history | `components/DemandDetailsDrawer.tsx` |
| Merge dialog: search + pick survivor, side-by-side count preview, reason | `components/DemandMergeDialog.tsx` |
| Settings dialog: threshold inputs (validated), notifications switch, stale days | `components/DemandSettingsDialog.tsx` |
| Hooks/keys for dashboard/detail/settings/merge/status | `hooks/useDemand.ts`, `api/demand.api.ts`, `types/demand.types.ts` |

Badges follow the house `StatusBadge` + `lib/*-format.ts` pattern. The admin page is English-only, consistent with warranty/pricing (the POS dialog keeps its Bangla translations).

## 4. Testing (API-flow rule satisfied)

**`src/test/demandTrackerPhase2.integration.test.ts` — 8/8 passing** through the real HTTP app:

1. Dashboard stats match seeded demands (incl. accurate unique customers = 1).
2. Detail: request timeline with linked customer vs walk-ins, both locations present, history order `approved → under_review → new`, `stockByLocation` null while unlinked.
3. Per-location live stock once a product/variant is linked (seeded linkage — the link endpoint itself is phase 3).
4. List: `level` filter agrees with computed badges, `locationsCount` = 2 across outlets, date window includes/excludes correctly.
5. Merge: 5 requests land on the survivor, source vanishes from the list, `merged` history row names the target, guards (re-merge/self/foreign) all reject.
6. Settings: defaults → invalid ordering 400 → patch to 4/6/9 → existing 5-request demand re-buckets to `potential` (level filter agrees).
7. Level-crossing notifications: silent below High; crossing High → 1 warning; same level same day → deduped; crossing Very high → critical; opted-out business stays silent.
8. Stale sweep: backdated under-review demand → exactly one `demand.stale` notification; same-day rerun dedupes.

Phase 1 suite still **15/15** after the changes. Full backend suite: **1182 tests, 0 failures** (`INTEGRATION_TESTS=1`, `ezpos_test`). Frontend: `vite build` ✓ (44.0s), `tsc --noEmit` clean.

## 5. Deviations / notes

1. **Level-crossing dedupe is per-day, not once-ever** — `notifyInTx` appends the date to every dedupe key (house behavior, not changed). Practically: a still-growing demand re-notifies at most once per level per day, which is reasonable signal; once-ever semantics would need a shared-service change.
2. The drawer shows live stock only when a demand is linked to a product — linking arrives with phase 3 (the detail endpoint already renders it, tested via seeded linkage).
3. Dashboard `uniqueCustomers` counts DISTINCT customer ids across live demands (accurate), while the per-row `uniqueCustomerCount` stays per-demand — both displayed separately.

## 6. How to try it (your walkthrough)

1. Start backend + POS. Sidebar → **Demand Tracker**.
2. The stat cards summarize what your phase-1 testing recorded (F9 requests land here).
3. Click any row → drawer: metric tiles, the requests timeline (who asked, where, when), status history.
4. Workflow: pick a demand → **Under review** → **Approved** (reason is optional and recorded). Watch the history list grow.
5. Record the same product twice with different spellings from POS F9 → the two demands show separately → open one → **Merge…** → search the other → merge. Requests move; the duplicate disappears from the list.
6. **Settings**: raise High to 6 → every demand instantly re-buckets; toggling owner notifications off silences threshold alerts.
7. In-app: cross the High threshold again (record 6+ requests on one product) → the POS bell shows "— high demand"; demands left undecided past your stale days get daily reminders.

## 7. Next phase

**Phase 3 — Product & purchase integration**: link-product, create-product (prefill existing Add Product page + service path), create-purchase-order with the advisory suggestion and duplicate-PO claim guard, and the receiving hook that flips demand status to Ordered / Partially received / Available.
