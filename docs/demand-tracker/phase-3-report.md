# Phase 3 Report — Product & Purchase Integration
# Product Demand Tracker

Branch: `feature/demand-tracker`
Date: 2026-11-28
Status: **IMPLEMENTED AND TESTED** — 7 new integration tests replicate the full demand→product→purchase→receive flow through the real HTTP app; full backend suite green; FE build + tsc clean. **No schema changes** (migration 0099 columns already carried `product_id`, `variant_id`, `linked_purchase_id`).

---

## 1. What this phase delivers

The complete demand workflow now closes the loop: an approved demand becomes a **real catalog product** (via the pre-filled Add Product page or the guided quick-create), then a **real purchase order** (with the advisory suggestion and a duplicate-PO guard), and **receiving goods flips the demand's status automatically** — Ordered → Partially received → Available — exactly when stock actually arrives. Supplier purchase history appears as read-only hints. Nothing is auto-ordered; the owner chooses quantities, suppliers and prices.

## 2. Backend additions (`demandPurchaseBridge.ts` + small refactors)

| Endpoint | Permission | Purpose |
|---|---|---|
| `POST /api/product-demands/:id/link-product` | `demand.manage` | Link an existing product (+ optional variant; default variant auto-picked). Verifies product/variant belong to the business, refreshes `availability_class`, audit `demand.product.linked` |
| `POST /api/product-demands/:id/create-product` | `demand.manage` + `products.create` + `requireLocationAccess` | Guided quick-create via the **existing** `addProduct.createProductInTx` service with the audited defaults (physical, no tracking, one zero-stock default variant, `source: "purchase"`). Demand row locked `FOR UPDATE` → retry = 409 instead of a duplicate product. Audit `demand.product.created` |
| `POST /api/product-demands/:id/create-purchase-order` | `demand.purchase.manage` | Single-item PO via `purchases.createPurchaseInTx` **inside the demand's transaction**; the `FOR UPDATE` read + `linked_purchase_id` write form the duplicate-PO claim (retry = 409, exactly one PO exists). Flips demand `approved → ordered` with a related-purchase history row. Audit `demand.purchase_order.created` |

**Detail additions** (advisory, read-only): `purchaseSuggestion` — customers-asked vs in-stock-now vs on-order vs sold-30d + `suggestedQuantity = max(asked − onOrder − stock, 0)`; `supplierHints` — per-supplier last received price/date, total received, lead time (derived from purchase history, same approach as procurement — no new link table); `linkedPurchase` — PO number, status, supplier.

**Refactors (backward-compatible, the only touches to existing modules):**
1. `purchases.createPurchase(businessId, data)` → now a thin wrapper over the new `createPurchaseInTx(tx, businessId, data)`. Reorder module unaffected (still uses the wrapper).
2. `addProduct.createProduct(businessId, locationId, data)` → same split, `createProductInTx(tx, …)` + PG-23505→409 mapping stays on the HTTP wrapper.
3. **Receive hook** — new leaf module `demandReceiveHook.ts` (no import cycles): `updateDemandsOnPurchaseReceive(tx, …)` called (a) inside the receive transaction right after `updatePurchase` persists `received`/`partially_received`, and (b) in `resolveOutstandingQuantities` after a short-receive cancel completes the purchase. No-op unless a demand links the purchase. The demand's status flip carries `relatedPurchaseId` + the PO number in history — availability is never asserted ahead of the real stock write.

## 3. Frontend

| Piece | File(s) |
|---|---|
| Drawer: **Link product** dialog (client-catalog search, variant pick) | `components/DemandLinkProductDialog.tsx` |
| Drawer: **Add to catalog** → navigates to the existing `/product/addproduct` **prefilled** (name/category/brand/model; applied as initial form defaults so the dirty guard stays clean) | `pages/AddProductPage.tsx` + drawer |
| Add Product page **auto-links** the fresh product back to the demand after creation (non-fatal on failure) | same file |
| Drawer: **Create purchase order** dialog — advisory 4-number panel, variant/supplier pickers, quantity prefilled from the suggestion, price prefilled from the last supplier price with lead-time hint | `components/DemandPurchaseOrderDialog.tsx` |
| Drawer: PO summary block (number, status, supplier) + supplier-history block | `components/DemandDetailsDrawer.tsx` |
| Hooks/keys for the three mutations | `hooks/useDemand.ts`, `api/demand.api.ts`, `types/demand.types.ts` |

Permission gating client-side: Link/Add-to-catalog under `demand.manage` (+ `products.create` for creation), Create-PO under `demand.purchase.manage` and only when status is `approved` with a linked product — backend re-verifies everything.

## 4. Testing (API-flow rule satisfied)

**`src/test/demandTrackerPhase3.integration.test.ts` — 7/7 passing** through the real HTTP app, including real receiving calls (`POST /api/purchases/receive`) and real short-cancel resolution (`POST /api/purchases/:id/outstanding-resolution`):

1. Quick-create from demand → product + default variant linked, availability `out_of_stock_here`, workflow unchanged, retry → 409.
2. PO creation → `PO-…` number, demand → `ordered`, claim set, advisory numbers correct (4 asked / 10 on order / suggest 0), duplicate POST → 409 and exactly one PO row in the DB.
3. Guards: unapproved demand 400, no linked product 400, wrong variant blocked.
4. **Full receive** → demand `available`, 10 units real stock at the receiving location, `outstandingOnOrder` back to 0, supplier hint shows last price ৳40, history rows carry `related_purchase_id`.
5. **Partial receives** → `ordered → partially_received → available` across two receiving sessions.
6. **Short-cancel resolution** (receive 6 of 10, cancel 4) → purchase completed → demand flips to `available` via the resolution hook.
7. Link existing product → default variant auto-picked, live stock shown; foreign business demand/product read as missing (404).

Phase 1 (15/15) + Phase 2 (8/8) suites still green. Full backend suite: **1189 tests, 0 failures**. Frontend: `vite build` ✓, `tsc --noEmit` clean.

## 5. Notes / small findings

1. **Location is required on quick-create** — product creation inserts opening stock rows keyed by location, so the route adds `requireLocationAccess()` (same contract as `POST /api/product`). Found via the flow tests (first run 500'd with `location 0` FK violation — exactly what the rule exists to catch).
2. The duplicate-PO claim relies on `SELECT … FOR UPDATE` re-reading the committed row (READ COMMITTED EvalPlanQual) inside the same transaction as the PO — tested by the duplicate POST returning 409 with exactly one PO row persisting.
3. Create-product's 409 uses `ConflictError`; the orphan risk (product created, link later fails in the same tx) is impossible now — both run in ONE transaction via `createProductInTx`.
4. The quick-create endpoint exists and is tested, but the FE default remains the approved prefill path (Add Product page); the endpoint is available for future quick flows.

## 6. How to try it (your walkthrough)

1. Demand Tracker → open a demand → **Under review** → **Approved**.
2. **Link product**: if you already sell it — search, pick, link; live stock appears in the drawer.
3. **Add to catalog** (if it's new): the Add Product page opens with the requested name prefilled — complete SKU/prices as usual, save → toast "Linked to demand".
4. Back in the drawer: **Create purchase order** → the advisory panel shows asked/stock/on-order/sold → pick supplier (last price + lead time prefilled) → quantity → create. Status flips to **Ordered**.
5. Purchases List → receive the goods (full or partial). Watch the demand flip to **Partially received** / **Available** on its own — stock shows in the drawer immediately.
6. Cancel a shortfall on the receiving screen → a completed PO still flips the demand to Available.

## 7. Next phase

**Phase 4 — Customer notifications**: interest handling on requests, the `product_arrived` comms template, `POST /:id/notify-customers` through the existing comms stack (consent + daily cap respected), per-request notification log.
