# Final local integrations audit, phases 1–35

14 December 2026 · Local engineering review · No deployment

**Release decision — keep external rollout on hold.** Local verification uses synthetic businesses and isolated PostgreSQL 18 databases on loopback. No merchant database, payment account, courier, public webhook or production store was changed. The existing phase 0 safeguards were included in the review.

## What changed in this audit

| Priority | Reproduction and impact | Resolution and regression evidence |
| --- | --- | --- |
| High | A WooCommerce checkout draft created a sale and reserved two units before the buyer submitted. A custom approval status also created an order. | Ignore provisional drafts during import and overnight comparison. A later pending event and its duplicate produce one sale. Unrecognized statuses require review. |
| High | A duplicate link could send an order to the wrong local variant. An omitted variation could fall back to the first active option. | Check parent and variation identity and require an unambiguous simple product for fallback. The test verifies no invoice or hold in either case. Stock and price exports check the links before the first write. The duplicate link returns HTTP 409 with no remote mutation. |
| High | A partial WooCommerce monetary snapshot could use current POS pricing when the remote total was missing. | Reject incomplete amounts or a foreign currency. Retain the older import format that supplies no monetary fields. The pricing suite checks preservation of complete WooCommerce totals. |
| High | The queue showed zero of 30 uncertain refunds when a worker discovered leases last touched three days ago. | Record the time of discovery, clear leases and retain the jobs for review. The recovery test races two workers across multiple batches and checks for repeated refund requests. |
| High | Recovery could scan other stores and already scheduled receipts could consume the full batch. | Limit receipt discovery to the requested store, skip existing work and respect exhausted retries. A fixture with 100 queued receipts, an exhausted job and a second store recovers just the next eligible order. |
| High | An overnight comparison missed a change from two units to one when the invoice total stayed the same. | Compare products, variation IDs and combined quantities with the linked invoice. Flag unsupported statuses and malformed amounts. Repeated checks preserve the original two-unit hold. The report labels the discrepancy in English and Bangla. |
| High | An explicitly selected website catalog listed private category and brand names. Stock reads exposed nine serialized units. A website could advertise three units of an assembly that checkout rejected. | Restrict curated directories to eligible selected products, including an empty selection. A separate hosted-shop test reproduced unpublished category and brand names. The hosted directory now checks publication and schedule. Website stock reads return zero for unsupported items. The component's independent stock stays available. POS and hosted-store assembly workflows retain their existing behavior. |
| Medium | V2 sandbox inventory accepted bad IDs, ignored the 200-ID limit and returned sample stock for a different requested variant. | Live and sample credentials use the same validation. Unknown sample variants return no quantity. V1 keeps its truncation indicator. |
| Medium | A trailing slash sent a quote through order handling. Malformed catalog paging and sort values were handled inconsistently. | Normalize the route before selecting quote, order or after-sales behavior. A quote remains read-only. Validate filters, page bounds and v2 sort options in both environments. |
| Medium | The first page of a price-sorted catalog showed BDT 120 ahead of a BDT 90 offer. | Use the website price for a single unit before paging. Check both sort directions, page boundaries and the switch back to base prices. |
| Medium | Opening a setup panel could steal focus from the next keyboard selection and interrupt business-mode review. | Cancel obsolete panel focus requests and preserve a later user selection. Chromium tests move focus before the animation frame and verify Enter opens review without saving. |

The stock test setup also depended on another suite removing the trial plan’s location limit. The fixture now assigns its synthetic business a dedicated two-location plan with transfers enabled. All 21 checks passed with the shared trial initially and finally limited to one location. Production subscription rules were unchanged.

## Scope and evidence by phase

The early phases are grouped by the behavior recorded in the [rollout guide](INTEGRATIONS-ROLLOUT.md). The linked records distinguish earlier implementation work from checks run during this audit.

| Phase | What the audit covered |
| --- | --- |
| [0](INTEGRATIONS-PHASE-0.md) and [1](INTEGRATIONS-PHASE-1.md) | Existing merchant safeguards, mode transitions, held sales, offline stock and shifts, access checks, stale revisions and keyboard confirmation |
| [2–9](INTEGRATIONS-ROLLOUT.md) | Channel setup, permissions, API key restrictions and rotation, customer sync approval, catalog, order creation and replay, stock holds, callbacks, payment, after-sales workflows and queue monitoring |
| [10](INTEGRATIONS-PHASE-10.md) | Tenant, site and branch isolation, checkout locks, merchant identity, split rollback and replay tests |
| [11–15](INTEGRATIONS-RELEASE-18.md) | WooCommerce publication and mapping, payment recovery, prepaid split invoices, delivery zones, developer tools and API contract |
| [16–18](INTEGRATIONS-RELEASE-18.md) and [19](INTEGRATIONS-PHASE-19.md) | Operations and recovery, large selection editor, shared stock, concurrent checkout and release checks |
| [20–25](INTEGRATIONS-PHASES-20-25.md) | Fresh migrations, restore and replay, store connection lifecycle, simulated payments and refunds, courier and exchange fixtures, Dhaka reconciliation and automated merchant journey |
| [26–30](INTEGRATIONS-PHASES-26-30.md) | Guided setup, developer explorer, operational alerts, mixed traffic, recovery and acceptance review |
| [31–35](INTEGRATIONS-PHASES-31-35.md) | Starter applications, real WordPress REST controller exercise, dashboard monitoring, comparison against gateway records, queue recovery and acceptance evidence |

## Verification on 14 December

See the [machine-readable test counts and load results](INTEGRATIONS-FINAL-EVIDENCE.json).

- **Backend** · 389 distinct passing tests across 33 named suites and standalone checks. The initial broad run recorded 375 passes and two failures while work continued. After the fixes, all 377 original cases passed on rerun, along with additional pricing and assembly coverage. One rerun cancelled 21 tests when the trial fixture could not create a second branch. After correcting the fixture and transfer permissions, all 21 passed. Counts use the latest result per suite and test name and omit duplicate passes.
- **Website** · 54 tests passed across nine files. TypeScript passed for both the website and backend. Targeted dashboard lint and Git whitespace checks passed.
- **Merchant and developer flows** · Chromium exercised setup, mode review, expired access, API key handling, switching businesses and sync monitoring in English and Bangla at 360 pixels. The developer explorer checked 88 previews and clipboard copies. The sample shop verified a lost response, safe retry, order lookup and inventory. Seven sampled accessibility scans returned no violations or unresolved results. This is partial browser coverage.
- **Starters** · 16 sandbox operations each in Node.js, Next.js server conditions, PHP and Laravel gave 64 executions. Six operations that need isolated provider or fulfillment testing remained outside the sandbox examples.
- **WooCommerce** · The [local WordPress harness](INTEGRATIONS-WOO-LAB.md) exercised real WooCommerce REST controllers, variation publication, lost-response recovery, order edits, cancellation and a partial offline refund. REST credential checks, webhook registration and signed delivery used the local harness. The WordPress data store used SQLite.
- **Recovery** · Fresh migrations on both clusters. A custom-format dump restored to a separate database. Source and restore matched on nine checks covering migration rows, businesses, sales, sale lines, invoice total, reservations, stock, jobs and nightly runs. The backup contained 236 migration entries and 2,402 sales. A second migration pass reported up to date.
- **Load** · The extended run during the audit used 30 rounds and 24 clients. 15,600 mixed requests produced 2,400 accepted purchases, 600 expected out-of-stock responses, 2,400 successful retries and zero duplicate sales. Per-round checkout p95 ranged from 573 to 1,631 ms. Other test processes shared the host. The final eight-check merchant pilot repeated the journey after the remaining fixes with 1,560 mixed requests, 240 purchases, 60 stock conflicts, 240 recovered orders and no duplicate sales.
- **Readiness** · Both environments returned `review_required` as expected. The final regression inventory contained 148 synthetic connections, three incomplete WooCommerce setups, 21 missing merchant configurations, 147 missing clean current nightly checks and 91 queue records requiring review. Tests deliberately create incomplete stores, old business dates and failed jobs. These counts do not represent merchant data. No pending migrations, changed channel migration hashes or missing required indexes were reported in either test cluster. Both read-only SQL reports ended in rollback.

## Remaining release checks

1. Rehearse a migration from the actual target schema using an authorized copy. Measure lock duration, backup restoration and rollback at representative scale. The existing development database was left untouched. This pass did not repeat the earlier historical migration-gap simulation.
2. Verify public HTTPS webhook creation, authenticated delivery, retry, reconnect and removal against the intended WooCommerce configuration. Include real product images, permission changes and merchant-specific custom statuses. Confirm the correct SKU and variation before repairing a link. Do not automatically resubmit an uncertain refund.
3. Verify SSLCommerz merchant identity, late notifications, settlements, refund evidence and per-shipment payments with provider sandbox credentials. Exercise courier booking, labels, COD, partial delivery and return against a courier test account.
4. Observe a real 02:00 Asia/Dhaka cycle and alert delivery. Run a multi-hour soak with representative workers and a large catalog, including website price lists and cost-based rules. Price sorting resolves potential overrides before pagination, so large campaigns need their own performance measurements. The mixed load run does not benchmark that path or establish a production capacity limit.
5. Complete the [merchant pilot](INTEGRATIONS-PILOT.md) with English and Bangla users. Confirm access boundaries, buyer-session ownership and operational recovery. Repeat the readiness inventory on the intended environment and resolve outstanding findings there before any release decision.

For procedures see the [API guide](STOREFRONT_API_GUIDE.md), [commercial checkout guide](INTEGRATIONS-COMMERCE.md), [bilingual store checks](INTEGRATIONS-STORE-CHECKS.md) and [local verification commands](INTEGRATIONS-PHASES-31-35.md#repeat-locally).
