# Phase 05 · Reconcile sales and customer credit

**14 December 2026 · ezPosLocalServer, ezPosBackend, POS and ezPosHardwareBridge**

## Decision

Phase 05 is implemented in the workspace. Keep production rollout on hold for a supervised store pilot and leave Phase 06 unopened. No production migration, deployment, external provider transaction, live store enrollment or physical drawer command was performed. The bridge binaries, driver protocol and printer settings are unchanged. The store service uses the backend built by ezPosLocalServer.

The highest-value check was recovering from a real cloud process outage. Six original store receipts matched six cloud receipts after upload. BDT 1,300 tendered less BDT 200 change equalled BDT 1,100 in applied cash. Both databases reported zero original due, zero VAT on these particular sales and no unexplained payment difference. Separate tax tests cover taxable sales.

## What a cashier or manager sees

- **At the store** use cash. A disconnected browser needs a valid allowance and a supported item. The current POS permits new disconnected checkouts only with cash. For credit or verified electronic payment, return to connected cloud checkout before taking payment. Existing direct cloud credit, collections and supported balance tenders keep their normal controls.
- **After a timeout** retry the original checkout key. Keep the browser profile, provisional reference and printed receipt. A sale held only in the browser is visible in its queue and appears in server reconciliation after upload.
- **Find a receipt** from Sales → Find an original receipt or check daily totals, or Settings → Hardware → Receipt review. Search by printed OFF reference, complete browser key, LAN invoice, original sale UUID, local numeric sale ID or confirmed cloud invoice. The active business and branch apply. Short references can collide. Check both invoice numbers and the full UUID before choosing a match.
- **Print copy** marks the receipt COPY and uses the receipt printing path. It does not enqueue a drawer action. Reprints use the existing receipt renderer, so later balances, item labels or template changes may appear. Use the original amount and due values for reconciliation.
- **At close** select the business day. Compare confirmed, pending and disputed groups by generation, counter, register, shift and currency. Cash received means tendered cash. Cash in the tender breakdown means the amount applied. Compare original due with current outstanding. Review tax, discounts, charges, delivery, stock changes and the counts of cancellations and refunds.
- **For a discrepancy** retain the original and check the browser queue, sale history, stock movements and ledger. Cloud reviewers with full access and sales.void may record a reasoned note or link an existing void, refund or collection. A link never moves money, changes the receipt or clears a disputed queue entry. A LAN-only dispute without a cloud receipt requires investigation before any financial correction.

## Implementation and safeguards

| Area | Behaviour |
| --- | --- |
| Atomic acceptance | [Migration 0245](../../ezPosBackend/drizzle/0245_accepted_receipts.sql) adds receipt history, publication evidence, review links and a status view. [Accepted-sale capture](../../ezPosBackend/src/sync/acceptedSale.ts) reads the actual checkout writes before commit. Sale, stock, payment, ledger, receipt and required store event roll back together on failure. Database triggers reject updates and deletes on history tables. |
| Recorded facts | The receipt includes line quantities, conversion snapshots, unit prices, adjustments, tax detail, batch quantities and costs, serials, charges, delivery details, coupon redemptions, commission attribution, customer UUID, payments, change and inventory effects. The record retains the original cashier, counter, register and shift when present, business day, generation and receipt references. A missing shift remains empty. |
| Replay | [Publication](../../ezPosBackend/src/sync/stockFeed.ts) archives pricing and tax evidence by content digest and branch generation. [Inbox processing](../../ezPosBackend/src/sync/inbox.ts) checks scope, identity, permissions, dependencies, reference, schema and historical evidence. Checkout uses archived base prices and tax rates. Before posting, the cloud compares the complete reconstructed facts digest. A mismatch rolls back posting and goes to review. Acknowledgement must match the original event and facts. |
| Limits on replay | Price lists, packaging, promotions, cost allocation, customer eligibility, markdowns, live permissions and approval requirements can still require review if they change. These paths can reject a historical checkout. They cannot silently accept a changed financial result. No manager token is transferred. Replication cannot initiate another charge, print or drawer movement. |
| Browser and credit | The current client queues quoted line prices, quantities, subtotal, VAT and total. A different result blocks posting. Legacy browser operations without quote evidence retain their compatibility path, including prior direct-cloud credit operations. Managed LAN credit stays disabled. Old store creates without accepted evidence require review. Previously acknowledged operations can be matched without resale. |
| Electronic payments | Managed branch card and Bangla QR checkout requires the verified provider path. Manual references and split electronic payments are disabled there. Existing standalone cloud branches retain their previous direct payment workflow. Provider confirmation is recorded from the captured payment intent. |
| Lookup and reporting | [Receipt APIs](../../ezPosBackend/src/modules/sales/receiptReconciliation.ts) use sales.view for lookup and reports.sales.view for daily groups. The store grants filter preserves the latter only when held. [POS review](../../pos/src/features/hardware/components/ReceiptReview.tsx) separates the original due from current debt. Review retries reuse a request ID. A changed reason or unrelated transaction is rejected. |

The payment difference sums absolute per-sale differences between the accepted total, initial payments and original due. A zero value alone cannot establish that both databases contain the same sales. Run [receipt-review.sql](../../infrastructure/local-server/receipt-review.sql) against each side for the same branch and date, then compare rows. The script excludes cloud-only sales. The daily report shows issuance totals. It does not replace the cash drawer close, collection and refund reports, provider settlement or general ledger. Later cloud corrections are not replicated to the store by this phase.

## Evidence from isolated testing

- The cloud process was stopped during checkout. One two-line sale included a 100 unit price. Before upload the cloud price became 125 and a new 10% tax rule was attached. The cloud kept the accepted total of 200, VAT of 0, tendered amount of 250 and change of 50. While offline the daily report showed two pending receipts totalling 300 and change of 200.
- On reconnect the browser key, OFF reference, stable UUID and both invoice references found the same sale on both servers. Receipt reads left the drawer command count unchanged. Daily groups matched. The read-only comparison independently matched all six original rows, including five distinct financial digests. Two different checkouts legitimately had identical financial facts.
- In a separate clone of the synthetic cloud fixture, three units were added to stock and its original lot to allow independent checkouts. Direct sales at 100 and 200 matched their corresponding LAN and browser-to-LAN financial snapshots and digests. Reusing each checkout key returned the same sale ID.
- A 100 sale applied 40 in cash from 50 tendered, returned 10 and recorded 60 due. Submitting the 60 collection twice created one collection. Outstanding became zero, original due and digest stayed unchanged. Review tests rejected an initial payment as a collection, an empty reason, an unauthorized cashier and conflicting retries. Direct updates and deletes of receipt history failed.
- The regression run covered full and partial credit, concurrent limits, refunds, voids and journal reversals, customer UUID mapping when independent local and cloud IDs collided, cashier and register attribution, revoked permissions, branch replacement, stock recovery and replay after lost acknowledgements. The UUID test covers synchronization of distinct customers. Manual consolidation of duplicate CRM accounts remains outside this test.
- During testing the store grant filter rejected the owner's daily report. The filter now carries an existing sales-report grant through to local access. A commission test fixture also needed explicitly active product and variant statuses. The production product eligibility rule was left intact. Both affected runs passed after correction.

## Test results

| Final check | Passed | Scope |
| --- | ---: | --- |
| Backend regression | 309 | 28 test files, including cash registers, staff permissions, due management, ledger, tax, payment intents, commission, stock, offline queues, catalog and storefront |
| Additional backend regression | 79 | Coupons, gift cards, loyalty, pricing application, overrides, promotions, receipt sharing, sales reporting, store credit and weighted sales |
| Stock revision tests | 4 | Corruption, rollback, repair and concurrency in a separate run |
| Cloud and LAN integration | 18 | Two backend processes and separate PostgreSQL databases, outage, restart, replacement, replay, recovery, revocation and close |
| POS tests | 63 | Receipt review, correction retry, payment controls, offline receipt, browser outbox, hardware commands and enrollment |
| Additional POS tests | 49 | Cart store, sale success and receipt renderers |
| Bridge tests | 25 | Configuration, pairing, hardware adapters and command handling |
| Store setup tests | 4 | Existing installation preservation, origin checks, pairing and credentials |
| **Total** | **551** | **No failed or skipped tests in the final runs of these suites** |

The extended pricing run uncovered one more test fixture problem. A raw SQL profitability fixture bypassed the checkout sequence and received an invoice number already assigned by the application. Giving that fixture a distinct test invoice allowed the financial assertions to run. Production invoice allocation and uniqueness checks were unchanged.

Additional checks outside the count included TypeScript checks for the POS, backend and bridge, Git whitespace validation, a fresh isolated production-mode setup using cached dependencies, and a compiled store startup test. Setup refused a second installation and preserved the existing configuration. The compiled store rejected missing schema markers, incorrect database identity and the wrong runtime profile. Its paused health and sale endpoints returned 503. Bridge end-to-end pairing, command delivery to a loopback TCP printer simulator, acknowledgement and audit records passed. A successful network write cannot prove a physical drawer opened.

## Pilot and rollback conditions

1. Follow [deployment section 7](../../infrastructure/local-server/DEPLOYMENT.md). Drain old queues before changing writers. Keep backups and the original browser profiles. Upgrade cloud and store through migration 0245, then verify a fresh policy revision before opening checkout. Older sales are still available through existing sales reports. This phase does not invent historical receipts for them.
2. Check real branch devices, local business-day boundaries, shift changes, languages and receipt templates. Exercise an inclusive-tax basket, approved override, changing promotion, full and partial due, collection and void. Verify an authorized provider sandbox checkout and review settlement with finance. The automated provider tests used controlled test responses.
3. Measure publication time, per-sale replay latency, policy history growth and daily report cost on a representative large catalog. A full archived policy is loaded for replay. Protect access to the new tables and backups because they retain sale and delivery details. Establish retention and restore procedures before enabling more branches.
4. If a tender, receipt or grant is unsafe, pause that operation before payment. For unresolved differences keep the original event, preserve both databases and stop close. Reconcile before reopening. Avoid deleting evidence, bypassing the schema checks or restoring over live data. No automated downgrade was attempted.

The tests used synthetic data on a temporary local PostgreSQL cluster. No production credentials or real customer records were required. The cluster was stopped after verification. Ports 3100, 3200 and 55783 were confirmed closed. Temporary databases, test-only credentials, installation artifacts and logs remain under `%TEMP%\ezpos-p01-a73edf561d`. Keep them isolated from live installations. These results cover the listed suites and scenarios. Physical-device behaviour, real provider settlement, a full production-scale migration and every unrelated repository test remain outside this evidence.
