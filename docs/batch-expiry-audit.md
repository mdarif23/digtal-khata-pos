# Batch, lot and expiry intelligence

See the [Stage L assessment](batch-stage-l.md) for the current verification results, scope and remaining checks. The [operator guide](batch-operator-guide.md) covers day-to-day use.

Read-only source audit of ezPos at `dfd318fb`. The status below describes the baseline implementation. Earlier validation evidence lives in [Core POS production readiness](core-pos-production-readiness.md). Test execution for this change is recorded separately below.

## Existing architecture and gaps

| Workflow | Existing implementation | Gap to close |
| --- | --- | --- |
| Application and report | React 19, Vite, TypeScript, Tailwind and shared shadcn-style components in `pos`. Zustand handles POS state and React Hook Form/Zod handle receiving forms. `ReportsHub.tsx` opens `BatchExpiryReport.tsx` at `/reports?tab=batch-expiry`. Express serves `GET /api/reports/inventory/batches` through `reports.routes.ts`, with tenant membership, `reports.inventory.view` and verified location scope. | The date picker sends periods that the query ignores. Expired and soon-to-expire KPIs count one page. Integer casts round weight quantities. Expiry ties have no stable page order. CSV contains the loaded page. The report reads original purchase cost and stays limited to layers with positive remaining stock. |
| Inventory and valuation | PostgreSQL and Drizzle. `inventoryStock.ts` holds on-hand by business, variant and location. `inventoryBatches.ts` holds cost layers with fractional balances, dates, receipt references and transfer provenance. `inventoryMovements.ts` records physical movement by variant/location with a source reference. Generated `landed_cost_per_unit` adds posted landed cost to original purchase cost. | A batch number serves as a label on a cost layer. Physical manufacturer-lot identity, supplier-lot identity and lifecycle restrictions are absent as first-class concepts. Movements alone cannot reconstruct every batch event. Some imported or legacy stock lacks reliable provenance. |
| Catalog, policy and receiving | Product tracking types and per-product manufacture/expiry required flags. `purchases.service.ts` and `purchases/receive/` perform split and partial receipts, record rejected quantities and discrepancies, convert receiving UOM to base units, and write receipt, layer, stock and movement data. Receipt submissions support transaction-scoped idempotency and row locks. The receiver can scan supported GS1 supplier labels. | A correctly formatted expired date can pass the accepted receiving path. No minimum days or percentage, explicit approved quality disposition, distinct best-before/use-by semantics, or per-batch rejected quantity trail. The repeated batch label on different receipts is valid. |
| POS, online orders and offline | `sales.service.ts` uses `consumeStockFifo`, which actually orders by expiry ascending, nulls last and ID as tie-breaker. Online fulfillment and several POS paths reuse it. The allocator locks candidate rows and records layer-level quantity and unit-cost snapshots in `sale_item_batch_consumptions`. The POS picker allows an exact batch selection. Offline replay has conflict handling for expired selections and quantity shortfalls. | `allow_with_approval` permits expired manual sales by design. Auto allocation and the batch picker use the database day while manual status checks use server-local JavaScript dates. Online relocation and transfers already use business-local dates. The manual-miss diagnostic fetches by batch ID alone and can expose another business or location's expired batch label. Reservations mostly commit variant quantities. Exact POS batch scan, shared quality restrictions and fresh offline recall enforcement need designs. |
| Refunds, returns and purchasing credits | `sales.service.ts` handles restock, inspection and damage dispositions. Original sale allocations can restore the original layers. Provenance gaps can produce a synthetic return layer. `purchaseReturn.service.ts` reduces batch/stock, records movements and uses existing purchasing-credit and financial paths. | A legacy return with unknown provenance needs an explicit eligibility policy. Physical inspection custody and batch-level supplier return eligibility/deadlines need durable evidence. |
| Transfers and adjustments | `stockTransfers.service.ts` handles approval holds, picking, dispatch, receipt, cancellation, exception custody, reversals and exception write-off. Transfer lots retain source provenance and original cost/dates where known. `stockCount.service.ts` handles approved adjustments and supports batch-linked counts. | A lot recall must cover in-transit, held and descendant layers. Transfer-exception write-offs cover a specific custody workflow. Ordinary stocked expiry disposal needs a batch-level approval and posting flow. |
| Forecasting, dead stock and balancing | `inventoryHealth.insights.ts` calls an existing FEFO shared-demand calculation by location/variant. It uses observed sales velocity and estimated aggregate holds. Inventory Health includes stock/lot reconciliation, trends, clearance scenarios and transfer handoffs. `demandAnalytics/` has forecast models, backtests, persisted job outputs and planning simulations. `purchasePlanning/` and procurement already support inbound, lead time, UOM, supplier offers and planning recommendations. | Forecasts need verified eligible balance, explicit date-boundary behavior, treatment for measured zero demand versus missing evidence, projected value and confidence. The stock-health score is variant-level. Reuse procurement and the existing transfer simulator after their inputs reflect restrictions and sellable stock. |
| Pricing and supplier quality | `pricing/` handles rules, promotions, price lists, resolver precedence and price floors. Inventory Health clearance estimates based on layer evidence and hands off to an inactive promotion. `procurement/supplierQuality.routes.ts` handles quality reviews. Receiving discrepancies and existing supplier performance are reusable evidence. | An ordinary variant promotion does not bind a markdown to the exact allocated layer. Supplier shelf-life rates, policy-aware short-dated receipts, and recovery attribution need dedicated metrics. |
| Notifications, audit and access | `jobs/commerceJobs.ts` scans expiry, `jobs/scheduler.ts` runs periodic work, and `services/notifications.ts` deduplicates and publishes to in-app SSE. Inventory Health has its own configured alerts/summaries. Express audit request context, audit logs, manager approvals, location scopes, role permissions and plan feature checks already exist. | Legacy expiry notifications use the database day and per-day deduplication. Recall, quality and recovery alerts need shared event identity and recipient/location checks. Review cost disclosure with `products.view_cost` as richer reports are added. |

## Proposed implementation and approval boundaries

1. **Establish one eligibility rule.** Use a validated business-local calendar date. Proposed boundary is sale allowed through the printed expiry/use-by date unless minimum shelf life requires earlier withdrawal. Treat best-before as a separate quality date. Remove the expired-sale override for expiry/use-by on live checkout. Keep FEFO and current landed-layer costing as the default. Tenant- and location-scope the allocator's diagnostic reads. Define behavior for legacy unknown expiry, offline terminals and late retries before enforcing new restrictions.
2. **Extend the existing data model.** Preserve `inventory_batches.id` as the receipt/location cost-layer ID and preserve existing sale allocation foreign keys. Add a tenant-scoped physical lot identity and a nullable layer link, using evidence from the manufacturer/variant/lot and original receipt. Transfer descendants inherit the link. Keep supplier and PO references on the existing receipt chain. Add versioned expiry policies using business defaults, then category override, then product override. Add quantity-specific quality cases and immutable transition events, plus recall cases that can block a physical lot and its descendants. Use active case balances to derive restricted units per layer. Keep the current stock and layer balances authoritative and use existing movements and journals for physical and financial changes.
3. **Enforce restrictions across transaction paths.** Validate each receiving layer, record acceptance/rejection/quarantine and support the existing UOM and duplicate-submit contract. Revalidate online fulfillment, POS, exchanges and transfers at commit, including held and in-transit stock. Inventory-changing operations must share the current stock-lock order, lock affected layers and enforce an idempotency key unique per tenant/operation with a payload check. Refunds must apply current restrictions when returning an original layer. Approved disposal should post one stock reduction, movement and inventory loss journal in the same transaction, reusing the existing stock-loss posting pattern after finance approval. Treat projections as read-only analytical values.
4. **Extend existing intelligence.** Reuse the FEFO simulation and demand history by variant/location once balances reconcile. One demand budget per day is shared across eligible layers in allocation order. Project unsold quantity from free units after simulated sales, and multiply by landed cost for projected loss. Report the observation window, confidence and missing inputs. Add explainable batch-level risk factors, supplier shelf-life quality, reorder warnings, and transfer comparisons that respect lead time and destination demand. Reuse the price resolver and floors for approved batch markdowns after agreeing how allocation, tax, discounts and mixed-price lines interact.
5. **Extend the current report surface and verify.** Preserve the existing navigation and endpoint. Add scoped KPIs, filtered/paginated batch inventory, calendar aggregates, a traceability detail view and permission-aware actions. Connect supplier, promotion and transfer handoffs to their existing screens. Reuse notification infrastructure and persist a deduplication identity per event, policy and recipient scope. Essential eligibility runs regardless of subscription. Apply existing report and feature entitlements to optional analytics.

## Database proposal and rollout

Introduce additive migrations with tenant-composite foreign keys for lot and layer links, verified location references, unique request identities and indexed active restrictions. Validate finite positive base-unit quantities and civil dates. A transaction must reject case quantities that exceed the locked layer's eligible custody balance. Index the live layer scope by tenant/location/variant and expiry, physical lot lookups, active restrictions and receipt/sale traceability. Verify new indexes against actual 1k, 10k and 100k layer plans before rolling them out.

Backfill only links evidenced by receipts or transfer provenance. Keep ambiguous historical layers visibly unresolved and keep historical transactions and costs intact. Dry-run the backfill against synthetic or isolated test data. Reconcile each business/location/variant's on-hand, layer balances, custody, movements and journals before enabling enforcement. Roll back by disabling workflow entry points while preserving newly recorded cases and audit evidence. After any quarantine or recall activation, keep its checkout block in force during rollback. Correct posted changes with existing compensating transaction patterns. A rollback that drops data needs separate approval.

## Verification required before release

- Run the existing backend FEFO, receiving, UOM, purchasing reconciliation, refund, online fulfillment, offline replay, transfers, reporting, supplier and forecast suites against `ezpos_test`. Extend them for local midnight, leap dates, minimum shelf life, missing data, stale recalls/holds, write-off retries, simultaneous operations, and tenant/location isolation.
- Use Playwright against the actual POS and API for split receiving, the report, checkout, recall after cart entry, returns, and disposal. Capture before/after screenshots at desktop and mobile widths. Measure checkout contention separately from list, calendar and forecast queries at the requested batch counts. Record fixture sizes and response distributions.
- Reconcile COGS across a mixed-layer sale, the supplier credit on batch return, preserved cost through transfer, and the single stock and journal entry for disposal. Verify that forecasts create no postings.

## Implemented foundation

| Area | Implemented behavior |
| --- | --- |
| Business calendar | Live allocation and the POS batch picker use each business's local date. A batch can be sold through its printed expiry day with a minimum of zero days. A minimum of 1 day blocks it on the expiry day. POS, component allocation, serial consumption, and online fulfillment use the existing batch cost layers. Until products can store separate date types, the existing expiry field is a hard expiry boundary. |
| Legacy expired approvals | Live checkout ignores the old expired-sale override, including when a legacy token accompanies the request. POS settings report the effective block and reject writes of the retired override. Historical transactions and stored audit events are preserved. |
| Policy editing | Open **Batch & Expiry → Expiry policies** with `settings.edit`. Choose business, category or product. Each field independently inherits from the next broader scope. The business scope with all fields inherited uses the product's existing date requirement at receiving and zero minimum days. An explicitly required date or positive minimum blocks missing dates for that operation. Historical unknown dates are eligible for sale unless a policy requires the date or sets a positive sales minimum. A missing manufacture date follows the existing product requirement. |
| Policy API | `GET /api/inventory/expiry-policy` reads the saved entry for the selected scope. `PUT` replaces that entry and audits changes. Omit query parameters for business defaults or include one of `categoryId` and `productId`. Set `requireExpiry`, `minReceiveDays`, and `minSaleDays` to null to inherit. Non-null day values are whole calendar days from 0 to 3650. The API verifies membership and permissions, and verifies category and product ownership before writing. |
| Receiving | The server validates each accepted layer against the business date and its effective minimum. Expired layers and layers with insufficient shelf life reject the submission before receiving any of its units. Use the existing rejected quantity and reason fields to record units refused at delivery. |
| Manufacturer lots | In the batch editor, supply both the printed manufacturer and manufacturer lot number when known. The identity is exact trimmed text within a business and variant. Different invoices, cost layers, supplier batch references and locations retain separate layer records. Known conflicting printed dates reject the receipt. Transfer receipts and batch-linked positive counts carry the lot link. Older layers retain their existing evidence. |
| Backup and restore | Inventory backups include expiry policies and manufacturer lots. Restore loads lot identities before dependent layers. Older packages preserve policy and lot records absent from the package and retain existing lot links on matching layers. |
| Report | `GET /api/reports/inventory/batches` keeps its paginated response and adds `summary.expired`, `summary.expiringSoon` and `summary.withoutExpiry`. KPIs and the page read one database snapshot. “Expiring soon” includes today through 29 days ahead. Counts follow verified location scope. The table preserves fractional quantities, sorts by expiry then layer ID, and includes recorded manufacturer lots. The CSV action exports the displayed page. The location filter remains available for multi-branch users. |

### Foundation rollout

Apply migrations `0208_inventory_expiry_policies` and `0209_manufacturer_lot_provenance` with `npm run db:migrate` from `ezPosBackend` before deploying the matching API and POS. The migrations add empty policy and identity tables and a nullable link to existing layers. There is no inferred historical lot backfill. Production migration and rollout require approval. Confirm the business timezone, exercise a split receipt, review one short-date rejection, and verify a mixed-layer test sale and the report from an assigned branch before scaling rollout.

For a configuration rollback, set the override fields to inherit and retain the recorded lot identities. Before any code rollback to a release that honors the legacy expired-sale override, set and verify the older `block` setting. A code rollback also restores the older date comparison and report behavior. Preserve both migrations and any receiving records made with them.

### Reconciliation and report performance

Both migrations were applied to isolated `ezpos_test`. All 129 selected PostgreSQL integration tests and 16 POS receiving and scanning tests passed. The integration suites covered batch allocation, concurrent checkout, offline replay, receiving, units, branch scope, transfers, landed cost, purchasing reconciliation, commerce, and backup and restore. They exercised a direct expired sale under both legacy settings and a rejected staff request for an unassigned branch or policy change. Type checking and both application builds passed. The backend build used a 6 GB Node heap.

The Playwright workflow passed in Microsoft Edge against the local API and test database. It received dated layers with a printed lot, simulated a date passing, verified that the picker excluded the expired layer, completed a FEFO checkout, inspected its result in the report, and saved a receiving policy. The captures show the report before and after at desktop and 390 px mobile widths and show the saved policy in the mobile dialog.

The isolated PostgreSQL integration suite exercised 50 units at ৳60 and 100 at ৳65. A 70-unit sale consumed 50 from the first layer and 20 from the second. The recorded costs totaled ৳4,300 and the second layer retained 80 units. A later purchase order linked the same manufacturer lot at a different cost. The transfer receipt kept the lot identity, the original expiry day and the ৳65 carrying cost. The receiving suite verified that a refused short-dated layer left on-hand and the purchase receipt count unchanged.

The report service returned a 50-row first page and its full-scope counts on loopback PostgreSQL. The synthetic fixture used 250 variants, five branches and 25 warm samples per scope and batch count. The fixture changes were rolled back.

| Layers | All branches p95 | One branch p95 |
| ---: | ---: | ---: |
| 1,000 | 13.59 ms | 18.01 ms |
| 10,000 | 45.83 ms | 20.50 ms |
| 100,000 | 130.32 ms | 53.22 ms |

The benchmark includes report-service and database time. HTTP, browser rendering, checkout contention and the future forecast workloads need their own measurements.

## Stage B — Batch quality, recall and disposal

Stage B covers the rules approved after Foundation. Apply migration `0210_batch_quality_controls` ahead of the Stage B API and POS after production deployment is approved. The migration adds empty quality, event and recall tables and an inheritable exact-batch policy field. Existing on-hand and cost balances need no backfill. Keep the Stage B safety checks enabled after recording any open case or recall. Rolling back to an API that does not read these records would remove the checkout and dispatch restrictions.

| Workflow | Behavior |
| --- | --- |
| Batch details | Select a batch number in **Batch & Expiry**. The detail view shows physical stock, quarantine, recall, recorded receipt and manufacturer lot references, and paginated history from batch-linked transactions. Landed cost requires `products.view_cost`. A referenced source batch is visible only within the caller's report scope. |
| Quarantine | Staff with `inventory.adjust` can open a quantity-level case with a reason. Quarantined units retain their physical and carrying balances while checkout and transfer dispatch use the remaining eligible quantity. Supplier returns and stock-count reductions leave case quantities intact. Partial releases require `inventory.approve_adjustment`; expired or recalled units remain blocked. |
| Lot recall | A business-wide owner with approval permission can activate a recall for a recorded manufacturer lot. Checkout and dispatch read the active block in the transaction. New accepted receipts of the recalled lot fail validation. An already-dispatched shipment can be received into physical stock, where its lot reference keeps the stock blocked. Restoring to the original batch also retains its restrictions. |
| Disposal | A staff member with `inventory.approve_adjustment` can dispose of a stated amount from a case or from expired or recalled stock outside a case. Disposal updates the batch, physical on-hand, movement and immutable event in one transaction. For a ledger-enabled business it debits stock loss account 5070 and credits inventory account 1050 at carrying cost. Reusing the same request key with the same payload returns the recorded event. |
| Exact batch | **Require exact batch at live checkout** is configurable using the policy scopes. POS requires a selected eligible layer. Offline replay rejects those products, and the POS checks for a still-eligible cached batch before recording other batch-tracked offline sales. The old offline snapshot cannot detect new remote restrictions while disconnected. Orders that cannot identify an exact layer cannot reserve or fulfill exact-batch stock. |
| Inventory backups | Include quality cases, events and recall records. Inventory restore checks for active restriction or disposal evidence missing from the source package before changing stock. |

### Stage B API

- `GET /api/reports/inventory/batches/:batchId?page=1` returns the scoped batch, open cases, and up to 25 recorded events.
- `POST /api/inventory/batches/:batchId/quality` accepts `action`, `quantity`, `reason`, `requestKey` and an optional `caseId`. The request key is a UUID. Release requires a case. A disposal outside a case requires expired or recalled stock.
- `POST /api/inventory/manufacturer-lots/:lotId/recall` accepts a reason and a UUID request key. This action blocks the recorded lot across branches.

### Stage B verification

Migration `0210` was applied to `ezpos_test`. All 81 selected backend integration tests and six POS tests passed. Microsoft Edge ran the receiving, FEFO checkout, policy and quarantine workflow against the actual test API. The integration tests verified that a lot recalled during transfer remained blocked at the destination, that exact-batch items could not sync as offline sales, and that restoring a backup taken before a recall did not remove the block.

The disposal test quarantined 32 of 40 units at a carrying cost of ৳50 per unit. After inspection released two units, concurrent requests with the same key disposed of 30 units once. The batch retained 10 units, the case closed, and one journal entry posted ৳1,500 to stock loss and inventory.

### Remaining gaps

The batch quality controls cover non-serial layers. Serial-level quarantine and disposal, recall closure and customer communications, documented supplier-return dispositions from active cases, GS1 enforcement at POS, searching depleted batches, and historical reconstruction from ambiguous provenance remain open. Batch markdown enforcement, recovery attribution, the calendar and dedicated lifecycle notifications remain planned. Essential safety verification covers the implemented API and fulfillment paths. Fresh-offline recall prevention and full checkout contention benchmarks remain open.

## Stage C — Expiry intelligence and planning

### Forecast and risk score

Open Inventory Health → Insights → Expiry risk. The existing `GET /api/inventory-health/insights?view=expiry` uses the selected branch scope and category. The printed-date horizon controls which rows appear. Expired and expiring costs cover the entire filtered set, including restricted stock. Each card estimates only the free portion of its layer. The report has no posting path.

1. Use the existing statistical demand service for the displayed variants and locations. It reuses same-day scheduled evidence for up to six hours. At least 15 of the last 30 completed business days need reconciled in-stock sales evidence. Exclude stockouts and unreliable days. Average eligible gross units per day, including measured zeroes. Missing evidence, mismatched layers or excess reservations suppress forecasts. Historical reconstruction caps confidence at medium. Sparse sales, volatility and weak backtests reduce it to low.
2. Within each branch and variant, sort every layer by printed expiry and ID before displaying the page. Exclude recalled layers, quantities under quarantine and layers beyond the sale cutoff. Allocate unassigned reservations once, earliest expiry first. The forecast assumes FEFO even where manual selection is supported.
3. Let D be the calendar difference between the last permitted sale date and today. Conservatively omit today's partial day. The last permitted day is still eligible at checkout. Expected units equal the lesser of free quantity and the positive remainder of D times daily demand after earlier expected sales. Unsold units equal free quantity less expected sales. Coverage divides free units by positive daily demand. The daily clearance target divides cumulative free units through this layer by D when D is positive.
4. Projected loss uses the unsold fraction of landed layer cost and requires cost access. Revenue at risk uses current list price and requires sales report access. Neither includes recovery, markdown or tax scenarios. For 200 free units at ৳60 with ten days and demand of eight per day, expected sales are 80, unsold stock is 120 and projected cost is ৳7,200.
5. The rounded score is `(100 − W) × unsold / free + W × max(0, 1 − D / 30)`. Urgency weight W defaults to 30. The UI offers 15, 30 or 50 for the current view. The API accepts integers 0 through 100. Low, moderate, high and critical start at 0, 25, 50 and 75. No score overrides a restriction. The example scores 62. These weights are exploratory and do not change saved business settings.

### Purchasing and supplier evidence

The approved planning change keeps physical quantities for reconciliation. Reorder and replenishment deduct active quality holds, recalls and sale restrictions before reservations. Projected inventory removes remaining stock after its sale cutoff once. Transfer supply excludes documented recalled or out-of-policy units at the later of today and expected arrival. Existing order quantities, posting, automatic ordering and purchase approval workflows are unchanged. The expiry view shows outstanding branch supply alongside a review warning. Incoming units do not consume current batch demand without a known rotation position.

Supplier Intelligence → Negotiation shows accepted and rejected base units by variant for the selected supplier, branch, currency and date range. Shelf-life metrics require a direct receiving-record link and matching receipt and layer totals. Days are weighted by dated units at the local receiving date. Shares use those dated accepted units as denominator. The descriptive 0–30 day band excludes already-expired units. Rejections include all causes. Missing shelf-life evidence stays unknown. This report does not assign fault or modify supplier scores.

### Limits

No new schema or migration is needed. Historical holds cannot be reconstructed perfectly. The forecast uses a constant rate, with no future promotion, seasonal or substitution adjustments. A transfer with no historical layer data cannot be traced to a manufacturer recall. Projected transfer supply is checked at arrival and is not aged again until received. Supplier terms, claims, attribution of losses, return economics, category comparisons and expiry-specific purchase-creation warnings remain incomplete. The earlier batch report benchmark does not measure forecast latency.

### Stage C verification

93 selected backend tests passed across inventory health, purchasing, calculation, forecast jobs, reorder, checkout and transfer suites against isolated fixtures. The recall test removed four destination units and one outstanding transfer unit from planning without altering shipment totals. The quarantine test removed 32 units from planning without changing physical stock. The expiry API test checked the ৳7,200 example, score weighting and restricted financial visibility. The supplier test verified missing evidence and 100 dated units received with 17 days left.

21 POS tests passed. Both builds and the POS typecheck passed with existing bundle warnings. Edge verified the receipt, FEFO, policy, quarantine and expiry screen workflow. The browser fixture used a separate seeded sales history for the 200-unit example, which displayed 80 expected sales, 120 unsold units, ৳7,200 projected loss and a score of 62. The supplier screen was component-tested only. No production database, pricing or ledger changes were made for this stage.

## Stage D — Approved batch offers and recovery

Migration `0211_batch_markdowns.sql` was applied only to the isolated local `ezpos_test` after checking the database name and pending journal entries. The two new tables reference the existing batch and sale item within the business. The batch anchors both the variant and the location. The offer retains its proposer, review and cancellation records. Each transition also writes to the audit log. The allocation table has one row per discounted sale item. The backup registry preserves both tables as same-business history.

### Reviewing prices

Select a batch number in the expiry risk view or the batch report. Open **Batch offers and recovery**. The scoped GET and POST path is `/api/inventory/batches/:batchId/markdowns`. Reading requires inventory reports and pricing view. A user with product pricing management can propose a price, date range and reason. Pricing managers can approve, reject or cancel. Users holding both permissions can act in both roles. Writes require full access. Approval and checkout check current availability, dates, list price, cost and minimums. Concurrent changes serialize on the batch. Pending and approved windows cannot overlap. Expired windows stop applying without a background job.

The starting suggestion uses the brief's example bands of 5%, 10%, 20% and 30% at 30, 15, 7 and 3 remaining printed days respectively. Unsafe starting prices are suppressed. The reviewer sets the final price and inclusive business-local dates within the permitted sale period. No list price changes. The proposed price is a review aid. It does not estimate incremental demand or compare supplier credits, freight or historical discount elasticity.

### Checkout and reporting

The live picker exposes a matching approved offer. The cashier chooses the offer or regular pricing. The regular FEFO path never selects an offer. Both quote and sale resolve the offer ID against the selected batch and live branch. No client-supplied offer price is trusted. The new path uses direct connected POS checkout in base units. Offline, hosted payment, composite and serial checkout are outside this offer path. A price list on that line, overrides, coupons, positive manual discounts, group reductions and promotions block the offer. Ordinary tax calculation still runs. Allocated net revenue must clear minimum price and gross margin after tax. Below-floor approval tokens cannot bypass this check.

Checkout stores the single exact consumption, landed cost and net line revenue atomically with the sale. A cancelled offer cannot be sold again. Its historical results remain visible. The report shows up to 50 offers, with retained quantity, list-price reduction, net revenue and gross profit restricted to users with sales, cost and profit access. It excludes voided and fully refunded sales and prorates net revenue by retained units after a partial refund. These are operational measures. They do not post ledger entries, include transfer or selling costs, or measure avoided write-offs.

### Transfer simulation

Existing stock balancing now returns expected batch IDs, quantities and last sale dates per source. Dispatch suggestions honor quality-adjusted units and stop at the first eligible FEFO layer that cannot cover the review period. Unknown transfer provenance blocks that pick. Destination demand, lane capacity, source reserves and access checks still apply. Picks are advisory and do not reserve stock or bind a draft. Actual dispatch must be checked again.

### Deployment boundary

Production migration remains unapproved. Before a later rollout, back up and reconcile inventory, pricing and sales history, verify migrations 0208–0211 in order, deploy the backend before POS clients, and verify branch access, refunds and a controlled quote. To roll back, cancel live offers, drain pending checkouts and revert application changes while retaining the additive evidence tables. Do not drop allocation history.

### Stage D verification

107 distinct backend tests passed across the selected suites, including four location-report tests beyond the 103-test run. The tests rejected a pending offer, overlap, wrong branch, wrong batch, conflicting discount, raised minimum price, cancelled offer and unauthorized viewer. The selected batch sold two units for ৳18 against ৳8 cost. A one-unit return restored the original batch and reduced retained revenue to ৳9 and gross profit to ৳5. The transfer simulation accounted for all 32 proposed units. The frontend passed 51 selected tests, type checking and a production build. The backend build passed.

Edge opened the batch from expiry risk, proposed and approved ৳90 against a ৳100 list price, selected the batch at POS, paid ৳90 and confirmed a ৳10 price reduction and ৳30 gross profit against a ৳60 landed cost. This was a test business on the isolated database. Partial refunds were API-tested. Dedicated markdown concurrency load tests, transfer browser verification and production deployment remain open.

## Stage E — Batch workspace and notifications

Open **Reports → Inventory → Batch & Expiry**. The workspace keeps the existing report and links to Inventory Health for the forecast, action center, transfers, trends and alert settings. Supplier quality opens the procurement negotiation report. On narrow screens a single report selector leaves room for the batch controls.

### Reading the report

The location, category, supplier and search controls scope the totals, calendar and table. View and expiry range then narrow the table. The business date is shown above the value totals. The four dated bands cover past dates, today through seven days, eight through 29 days and 30 days onward. Undated stock has its own group. Quarantine and recall can overlap any band. On-hand value includes blocked stock and sums known landed costs. Missing cost is flagged. The held value covers only held units. Recorded disposal cost sums posted batch disposals in the selected scope across all dates and causes. It includes damage as well as expiry. Each forecast remains an estimate for an individual layer. Each approved offer has a separate retained-sales report.

The inventory endpoint supports `search`, `locationId`, `supplierId`, `categoryId`, `expiryFrom`, `expiryTo`, `calendarDay`, `batchView`, `sortBy`, `sortDir`, `page` and `limit`. Both date endpoints are inclusive. A reversed interval is rejected. The SQL statement uses a consistent snapshot for the selected page, counts and calendar. Page order breaks ties by batch ID. Only users with product cost access receive cost values and only pricing viewers see offer status. The eligible quantity precedes variant-level reservations. Checkout checks actual availability again.

- Use **Depleted batches** for older transactions. The trace shows linked activity in groups of 25 and current manufacturer lot quantities within the permitted location scope. A missing manufacturer lot never groups unrelated layers. A purchase with remaining unheld units can open the existing supplier return review for authorized staff. Review the actual purchase allocations before posting.
- The server supplies counts, base quantities, known value and urgent counts by expiry date. Month, rolling week and 30-day timeline views filter the table by day or period. Sums of units across different products can mix units of measure.
- Choose columns, then save or restore one view per business, user and permission set on this device. CSV covers the loaded page, confirmed selected rows, or the visible history page. Selected labels use the browser print dialog. Selection is cleared when filters change. Stock writes require an individual review.
- **Urgent review** includes live batches due within seven days, past expiry, blocked by policy, quarantined or recalled. Clearance candidates are screened by date and availability. Opening an offer triggers the detailed eligibility and price checks.

### Alerts

Inventory Health settings add optional daily recall, quarantine and clearance reviews. Alerts use the existing snapshot, cooldown, active-condition resolution and summary settings. Clearance review checks remaining units and the sale window. It does not determine whether a discount is profitable. Alerts link back to the scoped batch. Reading the bell acknowledges a message. It does not release a hold or end a recall.

The legacy sweep uses the local business day, suppresses types covered by Inventory Health and skips delivered keys before ranking up to 200 candidates across tenants per pass. The next sweep can reach later candidates. Rows without verifiable branch scope are hidden. Notification preferences mute the user's messages. No checkout decision depends on a job, digest, subscription upgrade or notification preference.

## Stage F — Verification and deployment review

### Verified in the isolated environment

| Check | Result |
| --- | --- |
| PostgreSQL integration and calculation suites | 198 passed across 15 suites, zero skipped. Includes batch FEFO, reports location scope, inventory health, notifications, commerce, offline replay, backups, transfers, pricing, demand planning, purchase returns, landed costs, financial reconciliation and procurement intelligence. |
| POS tests | 81 passed in 10 files covering cart, quote, GS1 parsing, receiving, batch dialog, supplier returns, inventory pages, procurement and CSV handling. |
| Build | Backend TypeScript, POS type checking and Vite production build passed. Vite reported chunks above 500 kB. |
| Branch and cost segregation | Unassigned location requests denied, hidden trace inaccessible, cost redacted in rows and totals. Staff could neither see nor acknowledge a different branch's expired-stock message. The scoped lot breakdown excluded the other location. |
| Reconciliation | A hold on 32 of 40 left eight eligible with physical stock unchanged. Releasing two and disposing 30 posted 1,500 once to disposal expense against inventory. The write-off view showed the same amount. See Stage D for sale and partial-return recovery. |
| Edge | Test business on local PostgreSQL. Dated receiving, expired exclusion, FEFO sale, policy edit, hold, forecast, proposal and approval, connected offer checkout, retained revenue, depleted and expired views, calendar filtering, selected CSV download and saved-view restore passed. The report heading initially exceeded the 5-second assertion while loading. Its load allowance is now 15 seconds. |

### Release assessment

**Local implementation verified for the paths above. Production readiness remains conditional.** Only the isolated database received migrations. No customer communications, production writes or unattended pricing changes were performed.

- **Partial coverage.** A recall blocks known lot links. Historical layers without provenance, serial-level cases, a formal recall closure workflow, customer outreach and proof of a physical POS scan remain outside this implementation. Exact-batch items require connectivity. An offline client cannot learn of a new recall before reconnecting. The server rechecks replay.
- **Decision support.** The forecast and offer panels show scoped estimates and realized revenue. There is no consolidated avoided-loss measure, supplier return deadline engine, modeled discount elasticity, forecast-versus-actual series or automatic supplier claim. Return review remains purchase-based. Calendar quantities are operational. Snapshot alerts are periodic. Reading a notification is the acknowledgement available here.
- **Unverified.** Physical label printing, external email delivery, full restore rehearsal on a production-sized copy, sustained concurrent checkout against a large sales history, and browser coverage of every transfer, recall, supplier credit and disposal path. The automated tests are targeted regression coverage.
- **Rollout.** Before production, capture a restorable backup, reconcile branch stock to layer balances and inventory accounts, validate timezones and policies, and review the journal for unrelated pending changes. Rehearse migrations 0208 through 0211 in order on a restored copy using `npm run db:migrate` in `ezPosBackend`. Release the matching API before POS clients. Verify role access, expired rejection, a known-lot transfer and recall, prepaid and offline replay, approved price and refund, disposal journal and alert routing in a pilot branch. Monitor query latency, lock waits, replay conflicts and ledger differences before expansion.
- **Rollback.** Pause affected writes and drain in-flight checkouts. Retain all lot, case, disposal and offer records. Use a compatible release that enforces active holds and recalls. An older checkout that ignores restrictions is unsafe while restricted stock is present. Reconcile ledger entries with documented reversals through the normal accounting process.

### Final report performance

The opt-in benchmark in `batchFefo.integration.test.ts` requires `BENCH_BATCH_REPORT=1`, `INTEGRATION_TESTS=1` and the local `ezpos_test` connection. It inserts synthetic dated layers for one variant in one branch inside transactions which are rolled back. The test times the first 50 rows, full summary, filter choices and calendar through the service with cost and pricing enabled. It discards one warm-up, then takes 20 samples per size. Figures exclude fixture creation, cleanup, network, UI and checkout. The earlier five-location results apply to the foundation report only.

| Added batches | Median | 95th percentile | Maximum |
| --- | ---: | ---: | ---: |
| 1,000 | 34 ms | 53 ms | 58 ms |
| 10,000 | 250 ms | 281 ms | 287 ms |
| 100,000 | 2,449 ms | 2,654 ms | 2,708 ms |

At 100,000 batches the earlier query repeated policy lookups and measured 14,840 ms at the 95th percentile. Computing policy once per catalog variant and avoiding unnecessary purchase and lot lookups reduced that time. The local PostgreSQL instance also had an earlier fixture cleanup running during the benchmark. The initial cleanup was stopped after its query ran for over 20 minutes. The transaction-based replacement passed, including the benchmark and both focused suites (23 checks). Review source-batch foreign key indexing before any large maintenance operation. Profile tenant-specific catalog sizes, temp file usage and concurrent traffic before setting a production latency target.

The original 100,000 synthetic rows were removed in a scoped transaction using temporary supporting indexes. The follow-up query verified zero matching rows and zero remaining helper indexes. After the SQL changes, the backend build and the full Edge workflow passed again. The nine release-check screenshots include desktop, mobile, policy, quality, risk, offer, recovery and calendar evidence.

## Stages G–K — Local implementation, no deployment

This section supersedes the earlier stage notes for serial custody, exact checkout, recall follow-up, supplier recovery and verification. Migration `0212_batch_lifecycle.sql` was applied only to the local `ezpos_test` database. It extends the serial status enum, adds serial evidence to cases and events, creates unique batch label codes, indexes transfer source references and adds a tenant-scoped review history. Earlier lots and customer contacts were not inferred.

### G — Inventory safety

- Select a batch in Reports, preview the selection and print its Code 128 label with inventory adjustment access. For products with **Require an ezPos batch label scan at live checkout** enabled, scan that label into the batch picker. The sale checks the selected layer and code against live stock in the transaction. A valid code is reusable for its own batch. This verifies the label value. A copied code can be typed or replayed, so it cannot attest scanner hardware or the item physically handed over.
- Exact checkout changes an existing setting. Print the new labels before enabling it. Ordinary batch products keep live FEFO. The POS blocks new offline completion of batch and serial lines to avoid relying on stale recall and hold information. Previously queued operations still use the existing replay validation and conflict flow.
- In a serial batch, enter one serial per quality action. Quarantine changes its custody while preserving physical stock. A release checks the original serial and case. Disposal removes one unit and uses the same carrying-cost posting as quantity disposal. Counts include quarantined serials in physical stock and cannot write them off as missing. Supplier returns check the in-stock serial against the credited layer. Explicit selection from a different layer is rejected to preserve the purchase valuation.

### H — Recall follow-up

The trace for a recalled lot provides a business-wide review to users with unrestricted location access, inventory approval, customer and sales report access. The affected invoices come from recorded sale allocations and use completed sales only. A partial refund does not erase the original exposure. Walk-in sales can lack contact information. Operators record contact and acknowledgement or document unsuccessful outreach with a reason. Close follow-up only after resolving invoices and clearing physical stock, outstanding shipments and transfer exceptions. A mixed shipment can conservatively delay closure until resolved. The lot stays blocked permanently, including later returns. This is an operational record of outreach. No message is sent.

### I — Supplier recovery

Open **Supplier claims** in the purchase-linked trace. Enter the agreed return date, quantity and supporting evidence. The system allows one outstanding claim per batch. Inventory Health can alert seven days before the deadline, on the due date and when overdue, subject to the configured daily capture and cooldown. Withdraw a disputed or superseded claim with a reason. No external claim submission is automated.

The review path is `GET/POST /api/inventory/batches/:batchId/reviews`. Supplier review requires purchase view and return permissions in addition to inventory reports. A claim never reserves stock, changes a balance or posts credit. The existing purchase return transaction writes a credit allocation to each actual batch consumed. Line rounding is reconciled on the final allocation. Later returns against that batch count toward its latest open claim, even when entered directly in purchasing. A claim is covered when posted quantities meet its units. This measures supplier ledger credit, not a cash refund. Earlier returns have no synthetic allocation.

### J — Recovery analytics

**Recovery and claims** uses `GET /api/inventory/batch-recovery`. It follows the selected location and requires inventory reports, purchase view, sales reports, product cost and gross profit access. Outstanding claims appear in deadline order. The comparison uses all supplier-linked layers with a separate denominator for documented receipt and expiry dates. Monthly results use active months in the current and preceding eleven business-calendar months. Disposals include all reasons. The report checks allocations against both purchase-return totals and ledger credits.

Offer results use retained net revenue and carrying cost after refunds. Gross margin divides retained gross profit by retained net sales. The retention rate divides retained units by originally discounted units, excluding voids. Partial refunds restate the original sales month. These figures describe realized outcomes. They do not establish incremental sales, avoided spoilage or causal price elasticity.

### K — Hardening and verification

The expanded regression run passed 201 tests across 15 suites with zero skips. Subsequent targeted runs passed 40 checks for purchase returns, stock counts and synchronization, plus 26 batch, permission and benchmark checks. These overlap the larger suite and should not be added to it. The POS run passed 81 tests in ten files. React emitted a test warning for a purchase-return update outside act(). The browser checks used Edge, the local API and a synthetic business.

| Verification | Observed outcome |
| --- | --- |
| Contention | Twelve simultaneous checkout requests used one scanned six-unit batch. Six committed and six returned 409. The remaining quantity was zero and the consumption records totaled six. This is a bounded race test, not a sustained production traffic simulation. |
| Safety and access | Wrong and missing label values rejected. Held, disposed and mismatched serials could not be reused in quality actions. Cross-branch review requests failed. Inventory-only staff could not close recalls or open the financial dashboard. Label codes require inventory adjustment permission in the report and are stripped from the stock sync response. |
| Recall and claims | An outstanding shipment blocked closure. An exposed invoice needed recorded contact and acknowledgement before closure. Duplicate supplier claims failed. A two-unit return at 100 generated 200 in batch credit, matched the ledger, and cleared the open quantity. The daily monitor deduplicated the overdue alert. |
| Accounting | Retained gross profit was 5 after a one-unit return on an initial two-unit sale. The offer showed 50% of units retained. Neither a follow-up nor an open supplier claim changes cost or the general ledger. |
| Restore | A full encrypted test backup restored the label code and reinserted a missing review. The earlier test expected the restore to overwrite existing review history. The same-business history strategy preserves existing events, so the final fixture verifies recovery of a missing event instead. The older-package recall guard also passed. No production backup was opened. |
| Browser | One workflow received two serials, sold and refunded one, quarantined the other, verified its exclusion and recorded disposal. The second received dated batches, sold by FEFO, held and recalled a lot, opened an overdue supplier claim, entered the exact label into the picker, completed an approved offer sale and checked margin, calendar, CSV and saved views. |

The transaction-rollback report benchmark was repeated after migration 0212. It uses the same branch, one variant, 20 warm samples and page size 50 described above. The samples do not include the recovery dashboard, end-to-end page rendering or large sales history. Hardware, cache state and background workload can change results.

| Added batches | Median | 95th percentile | Maximum |
| --- | ---: | ---: | ---: |
| 1,000 | 26 ms | 34 ms | 40 ms |
| 10,000 | 128 ms | 165 ms | 168 ms |
| 100,000 | 1,484 ms | 1,707 ms | 1,820 ms |

### Boundaries

No deployment or external communication was performed. Physical barcode readability, scanner models, sustained multi-terminal throughput, production-sized recovery queries, real supplier contracts, off-site recovery and live message delivery remain unverified. Do not revert to an older client that allows tracked offline checkout or an API that ignores serial custody. Preserve the enum, scan codes, review and credit records. If reverting application code, suspend affected writes until the compatible checks are restored.

Final verification passed the backend build, POS type check, Vite build and both Edge workflows against the compiled backend. Vite reported bundles exceeding 500 kB. Git whitespace checks passed. No release was deployed.
