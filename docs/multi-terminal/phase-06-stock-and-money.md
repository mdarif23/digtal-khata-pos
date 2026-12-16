# Phase 06 — Stock and money rules

15 December 2026 · Inventory and finance · Development rehearsal

This change uses the existing web POS, cloud API and paired shop API. The [data ownership decisions](checkout-ownership.md), [operation receipts](phase-04-operation-receipts.md) and [shop recovery procedure](phase-05-recoverable-sync.md) remain in effect. No database migration or production configuration change is required.

## What can be sold

For each business, location and variant, convert demand to base units and add repeated lines. Lock the stock rows in order, then reread claims that may have changed while waiting. [Free stock](../../ezPosBackend/src/modules/inventory/stockAvailability.ts) is the lower of physical and eligible stock, less other commitments, floored at zero. Weights keep three decimals.

| Claim | How the check treats it |
|---|---|
| Storefront and paired shop | The reserved quantity already includes online orders and stock granted to the shop. A shop sells from its own budget. Channel limits and buffers further cap the storefront offer. |
| Pending card or QR payment | The active stock hold reduces availability until release or expiry. A later confirmation with no eligible stock goes to Finance for review. |
| Approved transfer | Protect the outstanding quantity. Only the shipment drawing on that transfer may use its own hold. |
| Browser terminal | Hold unspent active units even after expiry. When granting, count other terminals and retain this terminal's existing commitment. A quoted receipt debits its own allowance in the sale transaction. |

Expiry stops new browser sales. A late receipt dated before expiry can consume its own outstanding units. A quoted receipt goes to conflict review if the grant is missing, had expired at the time of sale or has insufficient units. An expired positive balance cannot be renewed or assigned to another device automatically. Freeze the affected terminal, drain its queue, match receipts by original keys and reconcile the physical count before releasing any proven unused remainder. Keep disputed units quarantined. There is no automatic release of expired leftovers.

Legacy uploads without a browser quote retain the historical overage review path. The browser timestamp and payload alone cannot prove when a disconnected sale occurred. The approved native pilot remains disabled. Trusted time, durable grant identity and atomic unit and value budgets remain prerequisites.

## Money and recovery

The sale, lines, batch costs, stock movements, tenders, customer due, register entries, applicable journal, accepted receipt and required sync record commit together. Tax and the sale journal use the original sale instant in the business time zone. Existing period restrictions still apply.

1. Persist the checkout or collection reference before contacting the provider. Only the creator starts a session. A lost reply leaves the original reference pending. Network calls run outside the stock and invoice transactions.
2. From **Collect due**, use **Check payment status**. The authenticated `POST /api/sales/:saleId/payment-intents/recover` looks up the outstanding reference for that business and location. Resume only the original available session. Refresh the invoice after a payment or when no pending collection is found.
3. A validated charge posts once. A changed balance, inconsistent provider evidence or failed posting leaves the invoice collection under **Payment Review → Payment discrepancies → Capture and payment differences**. A confirmed checkout that cannot fulfill uses the existing card checkout review. Preserve the bank reference and compare the settlement statement before correction or refund. Do not initiate a replacement charge.

## Acceptance evidence

* [Last unit](../../ezPosBackend/src/test/offlineTerminal.integration.test.ts) — Three races between two counters, a storefront reservation and an offline grant each produced one claimant. The expiry test blocked both terminals, then accepted the original pre-expiry receipt once. [Transfers](../../ezPosBackend/src/test/stockTransfers.integration.test.ts) also respected expired outstanding grants.
* [Unit conversion](../../ezPosBackend/src/test/crossMode.integration.test.ts) — A box of 12, two individual pieces and 1.125 weighted units consumed 14 pieces and 1.125 weight units. Both servers saw BDT 1,512.50 revenue and cash, zero due, BDT 605 cost and BDT 907.50 margin. The shop started with 30 of each and retained 16 and 28.875. Cloud physical balances moved from 60 each to 46 and 58.875. Both recorded the same remaining shop budget.
* The same basket with BDT 1,000 cash and BDT 512.50 credit was rejected on the cash-only shop. Connected cloud checkout accepted it once at the same cost and margin. Cloud physical balances became 32 and 57.75. Shop balances and the reserved budget stayed unchanged. This tests the authorization boundary. Mixed tender replication remains outside the approved scope.
* [Posting interruptions](../../ezPosBackend/src/test/salesUom.integration.test.ts) — Failures at ten writes covering sales, lines, batch consumption, batches, stock, movements, tenders, register, journal and receipt left no partial sale. A retry succeeded with the original key. The paired suite separately covers outbox failure, duplicate delivery and refund replay. A one-day VAT rate in Asia/Dhaka changed a BDT 130 invoice to 143 at midnight and back to 130 the next midnight. Receipt and journal dates agreed.
* [Verified payments](../../ezPosBackend/src/test/saleIntents.integration.test.ts) — Exercised lost sessions, an early callback, duplicated confirmations, concurrent recovery, changed due, the last poisha and a posting failure after validation. Provider responses were simulated.
* [Browser recovery](../../pos/e2e/core-pos-lifecycle.spec.ts) — The cashier collected BDT 40 against a BDT 100 invoice. The test dropped the reply after creating the gateway session for the remaining BDT 60, reloaded Sales, checked status, resumed the original session and reloaded the return page. The second verification recognized the existing payment. One initiation, zero due.

## Verification record

| Check | Result |
|---|---|
| API regression selection | 219 passed across 22 files. The courier report fixture requires the Professional plan from the [example catalog](../../ezPosBackend/scripts/seed-example-plans.sql). The full selection passed after seeding the disposable test database. |
| Optional receipt writer | 23 passed separately with the draft table on the disposable database. |
| Web POS and shared packages | 655 web tests and 7 shared checks passed. |
| Paired cloud and two shops | 31 passed with the default writer off and no draft table, before the final invoice collection refinements. All 10 selected recovery and accounting tests passed again on the final build. |
| Browser | 38 passed plus one competing-cart test across two API processes. |
| Build checks | API build, POS typecheck, production POS build and Git whitespace check passed. Vite reported large bundles. |

## Release and fallback

Keep production deployment and native pilot activation on hold. Verification uses local PostgreSQL databases on one host. Physical network failures, real provider settlement and container builds remain outside this rehearsal. If a discrepancy appears, suspend new grants or the affected payment method while keeping lookup and uploads available. Preserve original grants, pending receipts, confirmed charges and audit evidence. Reconcile before resuming. Correct posted differences through approved reversals or compensating entries.
