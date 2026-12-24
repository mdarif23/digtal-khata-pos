# Phase 0 — Read-Only Audit & Architecture Proposal
# Product Demand Tracker & Customer Demand Intelligence

Branch: `feature/demand-tracker` (at merge 19a88b4b, migrations 0000–0098; next free number **0099**)
Date: 2026-11-28
Status: **AUDIT ONLY — no source, schema, migration, seed, or behavior changes have been made.**
Implementation starts only after explicit approval of this plan.

Method: 8 parallel read-only auditors covered the master-prompt areas A–G plus frontend conventions, with file-level evidence. Every claim below cites a verified path.

---

## 0. Governing design principles (adopted from the master prompt)

1. **Extend, never duplicate.** Product creation, purchase creation, inventory, customers, notifications, finance — all reused as services. The tracker only adds: *demand records*, *aggregation*, *workflow*, and * glue*.
2. **Workflow status ≠ demand level.** Level (New/Potential/High/Very High) is computed from configurable thresholds at read time; status is an explicit state machine with history.
3. **Requests are immutable history.** Individual customer requests are never deleted or rewritten; merges move them to a surviving demand and record the merge.
4. **Availability is stock-derived, never asserted.** A demand becomes "available" only via a real purchase receive that actually incremented `inventory_stock`.
5. **Profit is actual, never estimated.** Analytics reuse the `sale_items.cost_at_sale` snapshot; potential demand and actual sales are never mixed in one number.
6. **No new paid/external dependencies.** No AI service, no SMS provider requirement. Deterministic matching + in-app notifications first; comms channels only if already configured.

---

## 1. Executive summary

| Question | Answer |
|---|---|
| Does any demand/request domain exist today? | **No.** No table, module, endpoint, or UI exists (`product_request|wishlist|notify_me|back_in_stock|customer_interest` greps are empty across backend and frontend). The feature is greenfield end-to-end. |
| Can a demand become a real product without duplicating creation logic? | **Yes.** `createProduct(businessId, locationId, data)` (`ezPosBackend/src/modules/addProduct/product.service.ts:485`) is service-callable with its own transaction and returns `{ productId }`. With `source: "purchase"` it registers a product with zero stock — exactly the demand case. |
| Can a demand become a purchase order without duplicating logic? | **Yes.** `createPurchase(businessId, data)` (`ezPosBackend/src/modules/purchases/purchases.service.ts:87`) is already called cross-module by the reorder service (`src/modules/reorder/reorder.service.ts:233`) — proven pattern. |
| Can we know when stock actually arrives? | **Yes, with one small hook.** Receiving increments stock via `incrementStockForReceive` (`src/modules/inventory/inventory.service.ts:48`) inside the receive transaction, but publishes no event. We add a demand-update call inside that transaction, guarded by `demands.linked_purchase_id`. |
| Can owners/cashiers be notified with existing infra? | **Yes.** `notifyInTx(tx, input)` (`src/services/notifications.ts`) with per-business dedupe keys + SSE push, and `queueAndSend(input)` (`src/services/comms.ts`) with consent + daily-cap checks for customer-facing messages. |
| Can analytics be actual, not estimated? | **Yes.** `sale_items.cost_at_sale` (numeric(14,6), captured FEFO/FIFO at sale time) plus verified refund-netting formulas; a demand profitability query copies the CTE shape of `getProfitabilityProducts`. |
| Main risks | (1) no purchase idempotency key — demand→PO must guard double-create; (2) no receiving event — needs the tx hook; (3) POS quick-create customer requires name+phone — anonymous requests stay `customer_id = null`; (4) `notifications` targets whole business, not roles; (5) Bangla product names do not exist as a catalog field — Bangla text stays on demand records. |

---

## 2. Area A — Product management (audit)

### What exists

- **Real creation path:** `POST /api/product` (`product.routes.ts:33`, chain `requireAuth → requireBusinessContext() → requireLocationAccess() → requireFullAccess → requirePermission("products.create")`) → controller `createProduct` (`addProduct/product.controller.ts:42`) → **service `createProduct(businessId, locationId, data)`** (`addProduct/product.service.ts:485`): plan-limit assert → reference validation → insert product → variants + options + `inventory_stock` rows → optional opening batch/serials + movement. Own transaction, returns `{ productId }`. Duplicate SKU/barcode PG errors map to 409 (`mapVariantUniqueViolation`).
- **Mandatory fields** (`addProduct/schemas/product.schema.ts`): `name` (≤100), `unitId`, `trackingType` (`none|batch|serial`), `productType` (`physical|service|digital`), `hasVariants`, `status` (`draft|active|inactive`), `source` (`purchase|opening`), `variants[]` (per-variant: `sellingPrice ≥0`, `alertQuantity ≥0`, `isDefault`, `status`). SKU auto-generates (`generateSku` → `document_sequences` → `SKU-000001`). `source:"purchase"` forces quantity 0 — "register for future purchase", no purchase price at creation (cost arrives with the purchase). **This is the natural fit for demand→product.**
- **Legacy trap:** `POST /api/products` (`products.service.ts:469`) inserts raw body with **zero validation** and no variants/stock. Never used by the tracker.
- **Tables:** `products` (no SKU/barcode/price/stock at product level), `product_variants` (SKU NOT NULL, barcode, `selling_price`, `reorder_point`/`reorder_quantity`/`alert_quantity`, `status active|inactive`), `categories` (hierarchical, guarded deletes), `brands`, `units` + `product_unit_conversions`, `product_images`/`variant_images` (two-phase post-create upload), `variant_barcode_aliases`, `product_taxes`. All business-scoped with composite `(id, business_id)` FK targets.
- **Status model:** product `draft|active|inactive` (zod-enforced; no `discontinued` value); no product delete endpoint — status patch is the lifecycle lever (`PATCH /api/products/updated_product/:id`).
- **Search:** POS loads the **whole catalog once** (`useProductsQuery` → `GET /api/products`, IndexedDB offline cache) and filters client-side (`ProductList.tsx:76-103`). Server search exists at `GET /api/barcodes/search` (ILIKE across name/SKU/barcode). **No trigram, no fuzzy, no Bangla name field anywhere** (grep `nameBn|bangla` → only `bangla_qr` payment method).
- **Frontend:** Add Product is a **full page**, not a wizard: `apps/web-pos/src/features/products/pages/AddProductPage.tsx` at routes `/product/addproduct` + `/product/:id/edit`; friendly defaults live in `features/products/constants/form-defaults.ts` (`productType:"physical"`, `status:"active"`, `source:"purchase"`, one zero-priced default variant).

### Consequences for the tracker

- "Add to catalog" opens the **existing** Add Product page pre-filled (name/category/brand/model) — the page already accepts query-prefill patterns via defaults; the demand context is carried by URL state. After `createProduct` resolves, `POST /api/product-demands/:id/link-product` binds the demand to the new `productId` (+ default variant). No second creation system.
- Programmatic creation (used only if the owner prefers a guided quick-create) can call `createProduct` server-side with synthesized defaults (`trackingType:"none"`, one default variant). Both options are cheap; the full-page prefill is the default proposal.
- Bangla request text stays on demand records (name field varchar(100) — truncate on product creation; the original Bangla string is preserved in the demand).

---

## 3. Area B — Purchase management (audit)

### What exists

- **Creation:** `POST /api/purchases` (`purchases.routes.ts:21`, `purchases.create` + `requireFullAccess`) → `purchasesService.createPurchase(businessId, data)` (`purchases.service.ts:87-278`): validates supplier (same business) and variants (active), computes financials (`purchaseFinancials.service.ts`), PO number from `document_sequences` (`PO-YYYY-…`, unique per business), one transaction. **Items are variant-keyed** (`variantId, quantity, purchasePrice, uomConversionId`); supplier optional (walk-in POs allowed); single-item POs valid.
- **No location in payload:** `X-Location-Id` header is validated but the purchase's `locationId` is stamped at **first receive**. A demand→PO cannot pre-assign the receiving outlet.
- **Lifecycle:** `statusEnum = ordered | received | partially_received` (no draft). Transitions computed by `calculatePurchaseStatus` (`receive/receive.calculations.ts:18`) and persisted in `updatePurchase`. Short-receive resolutions (`receive_later|cancel`) via `POST /api/purchases/:id/outstanding-resolution`.
- **Receiving:** `POST /api/purchases/receive` (`purchases.receive`) → `createReceivePurchase(businessId, locationId, data, actorUserId, canOverReceive)` (`purchases.service.ts:656-1143`), single transaction: stock upsert `incrementStockForReceive` + movement `recordStockMovement("purchase")` + batches (`insertInventoryBatches`, cost = that session's unit cost) + serials + `purchase_receiving_records`/`purchase_discrepancies` + capped payment + GL posting + cash drawer + price alerts + landed-cost delta. **Multiple partial receives per purchase** are native (cumulative `purchase_items.receivedQuantity`). All later receives must hit the same location.
- **Landed cost:** separate `landed_costs` document per purchase (never mutates PO line cost); allocations per item/batch.
- **Purchase returns:** `POST /api/purchase-return` deducts stock at the receiving location, FIFO from that purchase's batches, credits supplier ledger, reverses landed cost.
- **Suppliers:** `suppliers` table; endpoints under `/api/contacts/supplier*`. **No supplier↔product link table** — linkage is purchase-history-derived at read time: `GET /api/procurement/variants/:variantId/price-history` returns per-supplier `latestPrice`; `GET /api/procurement/price-overview` gives `lastSupplierId/Name`; `supplier_lead_times` is the only variant↔supplier table.
- **Idempotency: none** on `createPurchase` (no client request id; double-submit = two POs). The reorder module guards itself with an audit record (`purchase.from_reorder`) — the tracker must do the same (demand row claim + audit inside one tx).
- **Cross-module creation precedent:** `reorder.service.ts:233-242` calls `createPurchase(businessId, { items:[{variantId, quantity, purchasePrice, discount:0, tax:0}], supplierId, purchaseDate, discount:0, discountBasis:"fixed", tax:0, shippingCost:0 })` → returns `{ id, purchaseOrderNumber }`.

### Consequences

- "Create Purchase Order" from a demand = `createPurchase` with one pre-filled item; the demand claims the purchase (`linked_purchase_id` + audit) **in the same transaction** as PO creation to prevent duplicates from double clicks / retries. Owner still chooses supplier, quantity, price — suggestions are advisory.
- Demand→PO needs no new purchase statuses. Demand "Ordered / Partially Received" mirrors the purchase's status; demand "Available" flips on full receive.

---

## 4. Area C — Inventory (audit)

- **`inventory_stock`**: one row per `(business_id, variant_id, location_id)` (unique constraint); `quantity` + `reserved_quantity` (doublePrecision). **Stock is variant-grain only** — no product rollup. Missing row = never stocked at that location (distinct from zero).
- **`inventory_movements`**: signed-quantity ledger; `movementTypeEnum = purchase|sale|return|adjustment|transfer_in|transfer_out`; polymorphic `referenceType`/`referenceId`. Receive writes `("purchase","purchase")`; sales `"sale"`; returns `"return"`; adjustments `"adjustment"`; transfers ship/receive write out/in.
- **Batches/serials:** `inventory_batches` (`purchasePrice`, `landedCostPerUnit` generated, `quantityRemaining`, expiry — FEFO consumption), `serial_numbers` (per-unit states), `inventory_reservations` (online holds; `available = quantity − reserved_quantity`).
- **Availability formulas that exist:** `computeReorderRows` (`procurement/reorderPlanning.service.ts:286`) is the most complete: `available = GREATEST(stock − reserved, 0) + outstanding POs + in-transit transfers`, with statuses `out_of_stock|low_stock|needs_reorder|healthy`. `getStockForVariants` (`commerce/fulfillment.service.ts:692`) batch-fetches raw stock. POS uses raw quantity.
- **Reorder levels live on the variant** (`reorder_point`, `reorder_quantity`) — global per variant, not per location. Reorder suggestions are derived at read, never stored; `POST /api/reorder-suggestions/convert` already converts a suggestion to a PO via `createPurchase`.
- **No event/hook when stock arrives:** the receive path publishes nothing (no realtime, no webhook, no outbox). SSE `stock.changed` fires only from sale completion and stock-count approval. Demand "available" therefore needs **a hook call inside the receive transaction** (chosen — see §11) rather than polling.
- **Transfers:** `stock_transfers` (`draft|shipped|partially_received|received|cancelled`); destination stock increases only at receive; in-transit is derived.

### Consequences

- Availability classification for a request: `products/variants` existence → `inventory_stock` row at the requesting location → distinguishes *catalog-missing* vs *out-of-stock-here* vs *unavailable-here (stock elsewhere)* vs *inactive*. All queryable today with existing tables.
- Scenario F (multi-location) is satisfiable with per-location reads; no per-location thresholds exist anywhere, so per-location demand levels are out of scope v1 (business-level levels; location filter on requests).

---

## 5. Area D — POS and customers (audit)

- **POS screen:** `apps/web-pos/src/features/pos/pages/PosPage.tsx`, route `/`, **standalone full-screen** (outside `AppLayout`). Layout: toolbar row (`PosPage.tsx:406-439`) — `LocationBadge` left; right cluster `NotificationBell + SyncStatusIndicator | RegisterDialog + SalespersonSelect + CfdManageDialog | PosHotkeyManager + LanguageToggle + ThemeToggle`. **This toolbar is the home for "Customer Requested Product".** Below: `BundleCards`; left `SpeedKeyGrid + ProductList`; right cart form (`CartHeader` with customer combobox, `CartItems`, `CartCalculation`).
- **Hotkeys:** semantic bus `features/pos/hotkeys/hotkeyBus.ts` (`PosHotkeyAction` union + `useHotkeyAction`), translated by `PosHotkeyManager.tsx`, cheatsheet from `SHORTCUT_GROUPS` (each has i18n `labelKey`). Taken: F1–F8, Ctrl/Cmd+K, `/`, `?`. New action = extend union + manager switch + groups entry; dialog marks `data-hotkey-ignore`.
- **Product autocomplete source:** the client-cached catalog (whole-catalog query with offline cache) — the quick-request dialog can offer name suggestions from the same array plus previously-requested demand names (server `GET /api/product-demands/suggest?q=`), no new search endpoint needed.
- **Customers:** `customers` table has `phone`, `email`, **consent fields `marketing_opt_in` (default false) and `transactional_opt_out` (default false)**. `POST /api/customers` hard-requires `name` + `phone` — **anonymous/phoneless requesters cannot become customer rows**; walk-in requests use `customer_id = null` + typed contact fields on the request row (mirrors sales walk-in `customerId: null`).
- **Customer quick-pick:** full list client-cached (`useCustomersQuery`), Base UI `Combobox` filtered by name only (`CartHeader.tsx:96-163`); quick-create `CustomerDialog.tsx` does **not** auto-select the new customer — the demand dialog will wire selection explicitly.
- **Sales linkage:** `sales.customer_id` nullable; `sale_items` carries `variant_id`, quantity, `selling_price`, **`cost_at_sale`**; refunds with `restock` disposition return stock at the sale location.
- **Dialog/toast conventions:** Base UI `Dialog` (`components/ui/dialog.tsx`) for every POS flow; toasts via `toast.add({ type, title, description })` + `createEntityPromiseToast`; errors surface `response.data.message` (matches the platform-audit convention).
- **i18n:** react-i18next, namespaces `common|pos|payment|register|saleSuccess`, `en/` + `bn/` JSON, every `t()` passes `defaultValue`. POS-facing surfaces get both languages; recent admin pages (warranty, pricing) ship English-only.

### Consequences

- Quick-request dialog = a Base UI `Dialog` sibling of the existing page-level dialogs; toolbar button + free hotkey; catalog suggestions from cache; customer picker reuses the combobox pattern; full en/bn keys under `pos:*`.
- Recording must never block checkout: the dialog is independent of cart state and closes back to the POS grid.

---

## 6. Area E — Notifications and comms (audit)

### In-app (reuse target for owner notifications)

- Tables `notifications` (business-wide; `kind`, `severity info|warning|critical`, `title`, `body`, `payload jsonb`, **`dedupe_key` unique per business**), `notification_reads` (per-user), `notification_prefs` (per-user mute).
- **Single entry point:** `notifyInTx(tx, { businessId, kind, severity, title, body, payload, dedupeKey })` (`src/services/notifications.ts`) — inserts `onConflictDoNothing` on the dedupe index, **returns null when deduped**, publishes SSE `notification.created`. Dedupe convention: `dedupeKeyFor()` appends `:YYYY-MM-DD` for per-day throttle; omit the date suffix for once-ever-per-event.
- `kind` is a TS union (`low_stock | out_of_stock | … | system`); adding demand kinds = extend the union (DB column is plain varchar). Prefs UI doesn't exist yet (endpoints do).
- Frontend: `NotificationBell.tsx` dialog on the POS toolbar; unread count polled + bumped by SSE via zustand revision.
- **Limitations:** business-wide targeting only (no role targeting — owner/manager filtering is read-time mute only); no retention job (unbounded growth, same as today).

### Customer-facing comms (reuse target for "product arrived")

- Tables `comm_providers` (channels `sms|whatsapp|email`; providers `console|generic_http|whatsapp_cloud|resend`; encrypted config; one default per channel), `comm_templates` (closed `template_key` enum at API layer), `comm_messages` (log with `message_class transactional|marketing`, `entity_type`/`entity_id`, `status queued|sent|failed`, retries), `comm_settings` (per-business caps).
- **Single entry point:** `queueAndSend({ businessId, channel, customerId, recipient, templateKey, messageClass, entityType, entityId, variables })` (`src/services/comms.ts:767`) — consent + daily-cap checks (`transactional` needs no marketing opt-in), renders template (`{{var}}`), inserts row, delivers via the business's default provider, never throws (failure lands on the row; retry sweep covers provider errors). **No provider configured = `failed/no_provider_configured`** — the feature must degrade gracefully (in-app record first, message optional).
- Adding an "arrived" message = new `template_key` (`product_arrived`) in `comms.routes.ts` `templateKeySchema` + `DEFAULT_TEMPLATES`, sent `transactional`, `entityType: "product_demand"`, fire-and-forget after commit (pattern: `void sendSaleReceiptAfterSale(...)`).
- Dedup for customer messages: per-request `notification_sent_at` guard (application-level, like the one-receipt-per-sale pre-check); comm log provides history.

---

## 7. Area F — Multi-tenancy, RBAC, entitlements (audit)

- **Auth chain:** `requireAuth` (JWT, user re-loaded per request) → `requireBusinessContext()` (verifies `x-business-id` header against an **active `business_memberships` row**, computes effective permissions from DB every request, attaches subscription state) → `requireLocationAccess()` (validates `x-location-id`, non-owners need `user_location_assignments`) → `requireFullAccess` (blocks writes unless subscription full) → `requirePermission(key)`. `getBusinessId(req)` is the only sanctioned business accessor.
- **Query scoping:** every service query starts `and(eq(table.businessId, businessId), ...)`; joins re-assert tenancy; foreign rows read as not-found. Reference module = **warranty** (newest full module).
- **Permissions:** catalog `PERMISSION_CATALOG` in `src/rbac/permissions.ts` (key convention `<module>[.<submodule>].<action>`; owner holds wildcard `*`), seeded at boot by `ensureRbacSeed()`. **Adding keys = (a) catalog + `DEFAULT_ROLE_PERMISSIONS` entries, (b) numbered migration inserting keys `ON CONFLICT DO NOTHING` + role analogy backfills** (evidence: `drizzle/0064_warranty_management.sql` §9, `0065`, `0067`, `0068`, `0069`, `0076`).
- **Entitlements:** `subscription_plans.features` JSONB booleans; `requireFeature(key)` middleware + `assertFeature()` service checks; plans seeded by `scripts/seed-plans.ts` (free-trial / starter / professional / enterprise). **Warranty shipped with NO plan feature — permission gating only is a valid precedent.** If plan-gated, a features-JSONB backfill migration is required (0089 precedent).
- **Audit logging:** `recordAuditInTx(tx, { businessId, actorUserId, action, entityType, entityId, metadata, locationId, beforeState, afterState })` (`src/services/audit.ts`) — commits with the change; demand actions will use a `demand.*` namespace.

### Proposed permission set (7 keys, follows convention; names adaptable)

| Key | Purpose | Role defaults (proposal) |
|---|---|---|
| `demand.view` | List, dashboard, details | owner, manager, cashier, accountant |
| `demand.request.create` | Record a customer request | owner, manager, cashier |
| `demand.manage` | Edit, merge, link product, status transitions (review/approve/reject/dismiss) | owner, manager |
| `demand.purchase.manage` | Create purchase order from demand | owner, manager |
| `demand.notify.manage` | Notify interested customers | owner, manager |
| `demand.analytics.view` | Analytics tab (exposes profit figures) | owner, manager, accountant |
| `demand.settings.manage` | Thresholds & preferences | owner |

Migration backfill analogies (same technique as 0064): roles holding `sales.view` → `demand.view` + `demand.request.create`; holding `purchases.create` → `demand.purchase.manage`; holding `reports.financial.view` → `demand.analytics.view`; holding `settings.edit` → `demand.settings.manage`.

**Entitlement decision (needs your call):** recommendation = **no new plan feature initially** (permission-gated only, like warranty) — zero subscription data changes, fully backward compatible. Alternative: add `demandTracker` to `PlanFeatures` + seed + backfill migration and gate writes with `requireFeature("demandTracker")` (starter-up exclusivity). Default: permission-only.

---

## 8. Area G — Reports and finance (audit)

- **Per-product sales/profit exists:** `GET /api/reports/sales/products` → `getProductSalesReport` (`reports.service.ts:331-414`): per-variant `qtySold`, `grossSales`, `netSales`, `totalCost`, `grossProfit`, `profitMargin`, refund-netted (refunds on refund date; restocked cost added back only for `restock` disposition).
- **COGS basis:** `sale_items.cost_at_sale` numeric(14,6) snapshot at sale time (FEFO/FIFO batch blend from `consumeStockFifo`, batch `landedCostPerUnit ?? purchasePrice`); per-batch detail in `sale_item_batch_consumptions`. **No stored profit column** — profit is always `(selling_price − cost_at_sale) × qty` computed in SQL; GL mirrors it (`sales.ledger.ts` posts COGS 5010 from the same snapshot). Demand analytics built on `cost_at_sale` reconcile with dashboard net-profit and Finance P&L by construction.
- **Dashboard pattern:** `GET /api/dashboard_summary` runs 17 widget queries in `Promise.all` (`sales/dashboardMatrix.service.ts`); period presets `today|…|365d`; business-local timezone bounds; `locationFilter()` helper + `resolveOptionalLocationParam` for `?locationId=`. Reports envelope `{ success: true, data }`; errors via `sendSafeError`.
- **Financial gating precedent:** profit-exposing endpoints use `requirePermission("reports.financial.view") + requireFeature("advancedReports")`.
- **Funnel precedent:** storefront analytics counts `visit→product_view→add_to_cart→checkout_start` + `conversionRate = orders/visits` — the shape to imitate for demand funnels. **No demand entity exists anywhere.**
- **Care:** fractional quantities are `doublePrecision` (weight sales) — cast `::numeric`/`::float8`, never `::int`.

---

## 9. Existing reusable services (the reuse map)

| Need | Reuse (verified path) |
|---|---|
| Create product from demand | `createProduct(businessId, locationId, data)` — `addProduct/product.service.ts:485`; full-page prefill for UI |
| Create PO from demand | `createPurchase(businessId, data)` — `purchases/purchases.service.ts:87` (reorder precedent `reorder.service.ts:233`) |
| Detect stock arrival | hook call inside `createReceivePurchase` tx (small addition, §11); status from `updatePurchase` (`receive/receive.service.ts:293`) |
| Availability classification | `inventory_stock` reads + `products.status`; complete formula reference `reorderPlanning.service.ts:86-168` |
| Owner notifications | `notifyInTx` with dedupe keys — `services/notifications.ts` |
| Customer "arrived" messages | `queueAndSend` + new `product_arrived` template key — `services/comms.ts:767` |
| Consent | `customers.marketing_opt_in` / `transactional_opt_out` |
| Supplier hints | `GET /api/procurement/variants/:variantId/price-history`, `/price-overview`, `supplier_lead_times` |
| Actual profitability | `sale_items.cost_at_sale` + refund-netting CTE shapes (`getProfitabilityProducts`, `getProductSalesReport`) |
| Audit trail | `recordAuditInTx` (`services/audit.ts`) |
| Multi-location scope | `requireLocationAccess()` / `resolveOptionalLocationParam` / `listAccessibleLocationIds` |

---

## 10. Missing functionality (greenfield list)

1. Demand entities (canonical item, individual requests, status history, per-business settings) — no tables exist.
2. Aggregation + duplicate suggestion (deterministic normalization + bounded fuzzy suggestions; **no fuzzy dependency exists in-repo** — a small Dice/bigram similarity in TS, no npm addition).
3. Quick-request UI at POS (button, dialog, hotkey, i18n keys).
4. Dashboard page + filters + server pagination; status workflow + history; merge flow.
5. Demand→product and demand→PO glue (link endpoints + receive hook).
6. Customer interest states + "arrived" notification path + template key.
7. Demand analytics endpoint (funnel + conversion + profitability).
8. New permission keys + (optional) entitlement decision.
9. Migration(s) 0099+ (journal entry idx update included — known pitfall).

---

## 11. Architectural conflicts & risks (and resolutions)

| # | Risk | Resolution |
|---|---|---|
| R1 | `createPurchase` has no idempotency; demand→PO retried = duplicate PO | Claim purchase inside one transaction: `UPDATE product_demands SET linked_purchase_id…WHERE id=:id AND linked_purchase_id IS NULL` guarded insert + `recordAuditInTx("demand.purchase_order.created")`; claim failure = 409 |
| R2 | No event on receive | Add `updateDemandsOnPurchaseReceive(tx, businessId, purchaseId, status)` called inside the receive transaction; no-op unless a demand links the purchase. No polling, no new event bus. Fire-and-forget realtime refresh optional after commit |
| R3 | Anonymous requesters can't become customers (name+phone required) | Requests allow `customer_id = null` + typed `contact_phone/contact_email/customer_name` on the request row; linking later is a normal edit |
| R4 | Notifications are business-wide (no role targeting) | v1 accepts business-wide visibility + per-user mute; dedupe keys prevent spam. Role targeting deferred (schema change, low value now) |
| R5 | Concurrent duplicate requests (same normalized name) | Unique index `(business_id, normalized_key)` on demands + retry-on-conflict aggregation inside one tx |
| R6 | Matching false positives (auto-merge wrong products) | Only exact normalized keys auto-aggregate; fuzzy matches are **suggestions only**; merge is permission-gated + records history |
| R7 | POS quick-request must not disturb checkout | Separate dialog (sibling of page dialogs), own hotkey, `data-hotkey-ignore`, no cart interaction |
| R8 | Demand name ≤100 chars / product name ≤100 | Truncate on product creation; original preserved on demand |
| R9 | `GET /api/customers` returns all customers (no search) — fine; POS already caches it | Reuse cached combobox |
| R10 | No notification retention (pre-existing) | Out of scope; noted, unchanged |
| R11 | Demand quantity vs purchase quantity confusion | Demand metrics (requests, unique customers, requested qty) shown separately from ordered/received/sold quantities everywhere |
| R12 | No `discontinued` product status | Classification maps `inactive` (and `draft`) to "not sellable"; no schema change to products |

---

## 12. Recommended architecture

**Backend module:** `ezPosBackend/src/modules/demandTracker/` (name may become `productDemands/`; picked short for route brevity)

```
demandTracker/
  demand.routes.ts          # chain: requireAuth → requireBusinessContext() → requireLocationAccess() → requireFullAccess → requirePermission(...)
  demand.controller.ts      # zod safeParse + getBusinessId/getLocationId accessors only
  demand.service.ts         # request recording, aggregation (tx), list/detail/dashboard queries
  demandWorkflow.service.ts # status transitions + history + merge (tx)
  demandMatching.ts         # normalizeDemandKey + suggestMatches (Dice/bigram) — pure functions
  demandClassification.ts   # catalog/stock availability classification
  demandPurchaseBridge.ts   # create-product / create-PO / receive hook entry (calls addProduct + purchases services)
  demandNotifications.ts    # threshold + stale notifications via notifyInTx; customer arrive via queueAndSend
  demandAnalytics.service.ts# funnel + conversion + profitability (cost_at_sale CTEs)
  schemas/*.ts              # zod request/response schemas
```

**Mounting:** `app.use("/", demandRouter)` like warranty (full `/api/...` paths in the router).

**Frontend feature:** `apps/web-pos/src/features/demand-tracker/` (kebab-case, recent convention)

```
demand-tracker/
  api/demand.api.ts         # envelope-typed axios calls + toParams
  types/demand.types.ts
  hooks/useDemand.ts        # demandKeys factory + queries + mutations
  lib/demand-format.ts      # statusTone/statusLabel/level maps
  components/               # QuickRequestDialog, DemandStatusBadge, DemandLevelBadge, MergeDialog, PurchaseSuggestion, CustomerInterestList, table/
  pages/DemandTrackerPage.tsx   # dashboard + table + filters (+ tabs for analytics/settings)
```

**Wiring:** `AppRoutes.tsx` (`/demand-tracker` lazy + `RequirePermission permission="demand.view"`), `config/navigation.ts` entry, toolbar button + dialog + hotkey inside `features/pos` referencing the shared feature components.

**State:** TanStack Query for all demand data (key factory + invalidate-on-mutate); Zustand only for the quick-dialog open state if needed; realtime refresh via existing SSE subscription pattern (optional `demand.changed` event, advisory).

---

## 13. Proposed database changes (for approval — nothing applied)

**One migration: `drizzle/0099_product_demand_tracker.sql`** + `_journal.json` entry `{idx: 99, tag: "0099_product_demand_tracker", breakpoints: true}`. All tables business-scoped, timestamps `timestamptz default now()`, monetary `numeric`, FKs to composite `(id, business_id)` targets where applicable. No existing table is altered.

### Table 1 — `product_demands` (canonical requested product)

| Column | Type | Notes |
|---|---|---|
| id | serial PK | |
| business_id | int NOT NULL FK businesses(cascade) | tenancy |
| name | varchar(100) NOT NULL | as first recorded (en or bn) |
| normalized_key | varchar(120) NOT NULL | lowercase/NFKC/punctuation-stripped/collapsed; **unique `(business_id, normalized_key)`** — the duplicate-prevention core (R5) |
| category_id / brand_id | int nullable FK (composite) | carried to product prefill |
| model_spec | varchar(120) nullable | "Casio fx-991EX" etc. |
| status | varchar(30) NOT NULL default `'new'` | workflow: `new → under_review → approved → purchase_pending? → ordered → partially_received → available`; terminal `rejected | dismissed`; `merged` variant handled by merged_into_id. Transition map enforced in service; every change writes history |
| availability_class | varchar(30) nullable | snapshot: `catalog_missing | out_of_stock_here | unavailable_here | inactive | in_stock_here`; recomputed on request/link |
| product_id | int nullable FK products(composite) | set by link/create-product |
| variant_id | int nullable FK product_variants(composite) | default variant on create; owner can re-pick for PO |
| linked_purchase_id | int nullable FK purchases | claim guard for R1 |
| request_count | int NOT NULL default 0 | maintained from requests |
| unique_customer_count | int NOT NULL default 0 | COUNT(DISTINCT customer_id) |
| anonymous_request_count | int NOT NULL default 0 | requests without customer |
| total_requested_quantity | int NOT NULL default 0 | Σ request quantities |
| confirmed_interest_count | int NOT NULL default 0 | requests with interest `interested|wants_notification` |
| estimated_budget_max | numeric(12,2) nullable | max of request budgets (advisory) |
| first_requested_at / last_requested_at | timestamptz nullable | |
| merged_into_id | int nullable self-FK | merge target; source row kept forever |
| created_by | int NOT NULL FK users | |
| created_at / updated_at | timestamptz | |

Indexes: `(business_id, status)`, `(business_id, last_requested_at)`, `(business_id, request_count)`, `(product_id)`, `(linked_purchase_id)`. Demand level is **not stored** — computed from settings thresholds at read (thresholds are configurable; stored levels would rot).

### Table 2 — `product_demand_requests` (immutable individual requests)

| Column | Type | Notes |
|---|---|---|
| id | serial PK | |
| business_id / demand_id | FKs NOT NULL | demand aggregation target |
| location_id | int NOT NULL FK locations(composite) | where recorded |
| customer_id | int nullable FK customers(set null) | null = anonymous (R3) |
| customer_name | varchar(120) nullable | typed for anonymous |
| contact_phone / contact_email | varchar nullable | typed; used only for linked customer when customer_id set (no duplication) |
| quantity | int NOT NULL default 1 CHECK >0 | |
| estimated_budget | numeric(12,2) nullable | |
| notes | varchar(300) nullable | |
| interest_status | varchar(20) NOT NULL default `'none'` | `none | interested | wants_notification | no_longer_interested` (purchased is derived in analytics, not stored) |
| notification_sent_at | timestamptz nullable | one "arrived" notification per request (R/E6 dedup) |
| source | varchar(20) NOT NULL default `'pos_quick'` | `pos_quick | dashboard` |
| recorded_by | int NOT NULL FK users | |
| created_at | timestamptz | request time preserved forever |

Indexes: `(demand_id, created_at)`, `(business_id, location_id, created_at)`, `(customer_id)`. Preserve-history rule: rows are never deleted; request edits limited to interest_status/contact correction, audited.

### Table 3 — `product_demand_status_history`

id, business_id, demand_id FK, from_status nullable, to_status NOT NULL, changed_by nullable FK users (null = system), reason varchar(300) nullable, related_purchase_id nullable, related_product_id nullable, created_at. Index `(demand_id, created_at)`. Merge events also recorded here (action variant in metadata-free columns: to_status `merged` + merged_into in reason) — plus an audit row.

### Table 4 — `product_demand_settings` (per business, upsert on first use)

| Column | Type | Default |
|---|---|---|
| business_id | PK FK businesses | |
| potential_threshold | int | 2 (requests ≥2 → Potential) |
| high_threshold | int | 3 (→ High) |
| very_high_threshold | int | 5 (→ Very High) |
| owner_notifications_enabled | boolean | true |
| stale_review_days | int | 7 (0 = off; drives "awaiting review too long") |
| updated_by / updated_at | | |

Validation: `1 ≤ potential < high < very_high`. No notification rows: threshold events use `notifyInTx` dedupe keys `demand.level:{demandId}:{level}` (once per level) and `demand.stale:{demandId}:{date}` (per day).

### Permission seed (same migration, 0064 technique)

Insert 7 keys `ON CONFLICT ("key") DO NOTHING` + 4 role-permission backfills (§7 table). Fresh DBs get them via `ensureRbacSeed()` at boot.

### Rollback strategy

```sql
DROP TABLE IF EXISTS product_demand_status_history;
DROP TABLE IF EXISTS product_demand_requests;
DROP TABLE IF EXISTS product_demands;
DROP TABLE IF EXISTS product_demand_settings;
DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE key LIKE 'demand.%');
DELETE FROM permissions WHERE key LIKE 'demand.%';
```
(+ reverse journal entry removal.) No existing table or row is touched, so rollback is lossless for the rest of the system.

**Entitlement:** none in this migration (recommendation §7). If you choose plan-gating instead, a second migration backfills the features JSONB (0089 precedent).

---

## 14. API design (proposed; adapts master list to repo conventions)

All under `/api/product-demands`, chain per §7, zod-validated, envelope `{ success, data }`.

| Method & path | Permission | Purpose |
|---|---|---|
| `POST /api/product-demands/requests` | `demand.request.create` | Record a request. Body: name (required), quantity?, categoryId?, brandId?, modelSpec?, customerId?, customerName?/phone?/email?, budget?, notes?, interestStatus? Server: normalize → find demand by normalized_key (retry-on-conflict create) → insert request → recompute metrics → classify availability (catalog+stock) → fetch fuzzy suggestions (bounded) → threshold-crossing notification → audit. Response: `{ request, demand, aggregated, availability, suggestions[] }` |
| `GET /api/product-demands` | `demand.view` | Server-paginated list. Filters: q, categoryId, brandId, locationId (demands having ≥1 request there), created range, level, status, availability, sortBy (requests/quantity/lastRequested), page/pageSize |
| `GET /api/product-demands/dashboard` | `demand.view` | Stat cards: totals, unique products/customers, by level, awaiting review, approved, ordered, received/available (Promise.all widget pattern) |
| `GET /api/product-demands/:id` | `demand.view` | Detail: metrics, computed level+trend, requests (paged), status history, availability now (live stock), linked product/purchase, supplier hints (procurement endpoints data) |
| `PATCH /api/product-demands/:id/status` | `demand.manage` | `{status, reason?}` — validated transition map (covers review/approve/reject/dismiss; history + audit; approve → `purchase_pending`) |
| `POST /api/product-demands/:id/merge` | `demand.manage` | `{targetDemandId}` — moves requests, recomputes target metrics, marks source merged, history+audit both sides |
| `POST /api/product-demands/:id/link-product` | `demand.manage` | `{productId, variantId?}` — verify same business; recompute availability; history+audit |
| `POST /api/product-demands/:id/create-product` | `demand.manage` + `products.create` | Calls `addProduct.createProduct` with synthesized defaults + overrides; 409 if `product_id` already set or duplicate SKU/barcode; links + history+audit |
| `POST /api/product-demands/:id/create-purchase-order` | `demand.purchase.manage` | `{variantId, supplierId?, quantity, purchasePrice, notes?}` → advisory suggestion included in detail; calls `purchases.createPurchase` + claim (`linked_purchase_id`) in one tx (R1) + audit |
| `GET /api/product-demands/suggest` | `demand.request.create` | `?q=` — previously requested names for POS autocomplete (min 2 chars, LIMIT 10) |
| `GET /api/product-demands/settings` / `PATCH …/settings` | view: `demand.view`; patch: `demand.settings.manage` | Thresholds + toggles |
| `POST /api/product-demands/:id/notify-customers` | `demand.notify.manage` | Phase 4: `{channel}` — picks requests `wants_notification/interested` with `notification_sent_at IS NULL`, `queueAndSend` transactional `product_arrived`, marks sent, returns per-recipient outcomes |
| `GET /api/product-demands/:id/requests` | `demand.view` | Request history (paged) |
| `GET /api/product-demands/analytics` | `demand.analytics.view` | Phase 5: most requested products/categories/brands, by location, weekly/monthly trend, funnel, conversion + profitability (date/location filters) |

Purchase-suggestion (advisory, server-computed in detail response): total requests, unique customers, potential qty, current stock (variant × locations), recent 30-day sales of linked variant, existing open-PO quantity (from the `computeReorderRows` CTE pieces). **Never auto-orders.**

**Receive hook (R2):** inside `createReceivePurchase`'s transaction, after `updatePurchase`: `updateDemandsOnPurchaseReceive(tx, businessId, purchaseId)` — no-op unless `linked_purchase_id` matches; sets demand `partially_received`/`available` (+history rows, reason "purchase receive"). Also called from outstanding-resolution paths if a cancel/short-receive affects a linked purchase. This is the only edit to an existing module, confined to two call sites in `purchases.service.ts` / `outstandingResolution.service.ts`.

---

## 15. Frontend design

- **POS quick request:** toolbar button "Customer Requested Product" (+ hotkey e.g. `Ctrl/Cmd+D`, free key, cheatsheet entry) → `QuickRequestDialog` (Base UI Dialog, `data-hotkey-ignore`): name input with 2 suggestion sources (cached catalog + `GET …/suggest` debounced ≥2 chars), "similar existing demand" chips (suggestions → view/add-anyway), optional customer combobox (reuses cached list), quantity, budget, notes, interest toggle. Submit ≤2 fields (name only is valid). Success toast shows "Request #N recorded — demand now has M requests" when aggregated. en/bn keys under `pos:*` with `defaultValue`.
- **Dashboard page** `/demand-tracker` (lazy, `RequirePermission demand.view`, nav entry in `config/navigation.ts`): stat cards row → `DemandTable` (TanStack Table v9 per-feature table component, server pagination per warranty pattern) with columns name/brand-model/category/requests/unique customers/qty/first-last/level badge/status badge/location(s)/actions; filters bar (search debounce, category, brand, location, status, level, availability, date range) resetting page on change; row → details drawer (requests timeline, history, availability now, interest list, actions gated by `PermissionButton`).
- **Badges:** `DemandLevelBadge` + `DemandStatusBadge` wrapping `StatusBadge` with `statusTone/label` maps in `lib/demand-format.ts` (house pattern).
- **Settings dialog** (owner): threshold inputs with validation + stale days; lives on the dashboard page.
- **Analytics tab:** phase 5 — reuse `PageContainer/PageHeader` + simple bar/list widgets; numbers only from the analytics endpoint.
- **Merge flow:** `MergeDialog` with side-by-side comparison + explicit confirmation; suggestion chips in the table feed it.

---

## 16. Implementation phases (YOUR order — adopted)

Master-prompt phases are remapped to your priority order; dependencies respected:

| # | Phase (your order) | Contents | Master-prompt origin |
|---|---|---|---|
| 1 | **Quick demand recording** | Migration 0099 (tables + permissions) · module core: record+aggregate+classify+suggest · `POST /requests`, `GET /suggest`, minimal `GET /` (needed for suggestions) · POS toolbar button + `QuickRequestDialog` + hotkey + i18n en/bn · **integration tests replicating the exact call sequence before you try it** | §4 + aggregation core §5 |
| 2 | **Demand dashboard** | Full list+filters+pagination · dashboard stats · details drawer (requests, history) · status transitions + history · merge · configurable thresholds (settings UI) · demand levels · owner high-demand/stale notifications (notifyInTx dedupe) | §6 §7 §8 |
| 3 | **Product & purchase integration** | link-product · create-product (prefill full-page flow + service path) · create-purchase-order + advisory suggestion + claim guard · receive hook (status flips) · supplier hints in detail | §9 §10 (+§13 supplier read-only hints) |
| 4 | **Customer notifications** | Interest statuses on requests · `product_arrived` comms template key · notify-customers endpoint (consent+cap via queueAndSend) · notification log in details · graceful no-provider degradation | §11 |
| 5 | **Analytics** | Most requested products/categories/brands · demand by location/week/month · funnel + conversions · demand-to-sales profitability via `cost_at_sale` · sell-through · date/location filters | §12 |
| 6 | **Advanced intelligence + hardening** | Trend indicators (increasing/decreasing/stable) · stale-review scheduled reminders (existing scheduler) · supplier purchasing intelligence panel (price-history + lead times) · fuzzy suggestion tuning · performance pass (indexes, N+1 check) · full regression + multi-location/multi-tenant tests · docs | §7-advanced §13 §20-6 |

One phase at a time; per-phase: backend integration tests (your API-flow rule — the test replicates the exact API call sequence a user will perform, before you touch it), backend suite green, `tsc`/build green, phase report doc + feat commit (house workflow). **Migration 0099 is not auto-applied** — you run `db:migrate` when you approve.

---

## 17. Testing strategy

**Backend** (`ezPosBackend/src/test/*.integration.test.ts`, node test runner `tsx --test`):

1. Record request (name only) → demand created, metrics right; 2. Repeat request same normalized name → aggregated, requests preserved; 3. Case/whitespace/punctuation variants aggregate; 4. Different model specs stay separate; 5. Threshold levels at defaults + custom settings; 6. Status transition map (valid + rejected transitions); 7. Merge moves requests, recomputes, preserves originals; 8. Link existing product; 9. Create-product path (service-level) incl. duplicate-SKU 409; 10. Create-PO claim (double-submit → second call 409); 11. Partial receive → `partially_received`; full receive → `available` + stock actually incremented; 12. Location isolation (request at A doesn't show stock at B as "available here"); 13. Business isolation (foreign demand = 404); 14. Interest tracking + notify-customers dedup (second call skips sent requests; consent/cap respected); 15. Analytics: conversion + profitability vs known fixture values (reconciles `cost_at_sale`); 16. Unauthorized permission → 403; 17. Duplicate-submission guard; 18. Concurrent same-name requests (parallel creates → one demand, two requests).

**Frontend:** vite build + `tsc` are the gate (vitest has 4 known pre-existing terminalBinding failures — baseline). New pure-logic tests for normalization/format helpers colocated (house pattern).

**E2E mapping:** master scenarios A–F ↔ backend tests above (A=1-4, B=5, C=10-11, D=14, E=15, F=12-13); browser-verified by you on live data per walkthrough habit, after each phase.

---

## 18. Open decisions for you (answer with phase approval or separately)

1. **Entitlement:** permission-only (recommended, warranty precedent) **or** premium `demandTracker` plan feature (starter-and-up)?
2. **Add-to-catalog UX:** default = open existing Add Product page pre-filled (recommended) **or** also build a guided quick-create service path in phase 3?
3. **In-stock requests:** allow recording a request for a product that IS in stock here, with an "in stock" warning (recommended) **or** block it?
4. **Module naming:** `demandTracker` backend module + `demand-tracker` frontend folder with `/api/product-demands` routes (recommended) — or another naming?
5. **Hotkey:** `Ctrl/Cmd+D` proposed — confirm or pick another free key.

---

## 19. Deliverable statement

No code, schema, migration, seed, or behavior has been changed. Everything above is evidence-based from the audit. Implementation begins with Phase 1 only after your explicit approval of this document (including §13 schema and §18 decisions).
