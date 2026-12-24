# Phase 11.4 · Reporting and commerce

15 December 2026 · Connected internal pilot · Off by default

Open **Reports** on a paired Windows register or **Reports and orders** on the paired Android phone register. Finish or hold the basket first. Both clients use the assigned branch and the current user's live permissions. The existing web reports, accounting setup, settlements and courier integrations remain available on the web POS. Shop-server and disconnected writes remain disabled for this wave. The [approved offline limits](checkout-ownership.md) are unchanged.

## Test setup

Use an isolated, migrated cloud database with installed sign-in and the corresponding [Windows](phase-09-windows-pilot.md) or [Android](phase-10-2-android-checkout.md) checkout settings. Apply [native-office-pilot.sql](../../apps/api/drafts/native-office-pilot.sql) only on the pilot database. This optional receipt table is separate from automatic migrations, the previous waves and the integration job queue.

Enable the desired environment switches with `true`, restart the test API and sign in again. A paired terminal, full access, active membership, `pos.view` and `cash_register.view` are required. A cash shift is unnecessary for these functions.

| Read switch | Permission | Scope |
|---|---|---|
| `EZPOS_NATIVE_DAILY_REPORTS` | Per metric below | Today or yesterday in the business time zone |
| `EZPOS_NATIVE_EXPENSES` | `expenses.view` | Branch expenses excluding voided entries |
| `EZPOS_NATIVE_FINANCE` | `finance.view`, `finance.journal.view` | Branch lines of posted journals, including reversed originals and reversal entries |
| `EZPOS_NATIVE_COMMISSIONS` | `commission.view` | Commission entries for sales at this branch, including status and staff ID |
| `EZPOS_NATIVE_LOYALTY` | `loyalty.view`, `customers.view` | Business-wide points for customers with completed purchases here |
| `EZPOS_NATIVE_WARRANTIES` | `warranty.view` | Branch warranty number, invoice, serial, provider, status and expiry |
| `EZPOS_NATIVE_FULFILLMENT` | `orders.view` | Confirmed online sales assigned to this branch, including shipped records |
| `EZPOS_NATIVE_ALERTS` | `inventory.view`, `products.view` | Active variants at or below their alert level after reservations |

### Reconcile daily totals

Compare the same branch and business date on all three clients. The service calls the web report functions with the terminal's location. Each measure uses the corresponding web report permission.

| Measure | Web report | Permission |
|---|---|---|
| Invoice count, gross sales, refunds, discounts, net sales | Sales summary | `reports.sales.view` |
| Expected cash, counted cash and difference | Register close, closed drawers | `reports.sales.view` |
| Expenses | Expense totals by expense date, including unpaid bills | `reports.expense.view` |
| Stock now | Stock valuation quantity in base units | `reports.inventory.view` |
| Customer dues now | Customer receivables | `reports.financial.view` |
| Supplier dues now | Supplier payables, showing excluded foreign currency orders | `reports.purchase.view` |

Stock and balances are current snapshots even when yesterday is selected. Refresh after payments, stock updates or reversals. Concurrent activity between report requests can change a live comparison.

## Write permissions and dependencies

Enable the corresponding read switch and permission as well. Review each draft before confirming.

| Write switch | Additional permission | Effect |
|---|---|---|
| `EZPOS_NATIVE_EXPENSE_ENTRY` | `expenses.create` | Record today's unpaid bill with title, amount and optional active category. The normal expense policy applies. An activated ledger debits expense and credits payables. No settlement or drawer entry is made. |
| `EZPOS_NATIVE_ORDER_PROCESS` | `orders.process` | Start processing a confirmed, non-pickup online order. |
| `EZPOS_NATIVE_ORDER_PACK` | `orders.pack` | Record the first package and mark the order packed in the same transaction. |
| `EZPOS_NATIVE_ORDER_READY` | `orders.ready_to_ship` | Mark an order ready after recording a package. |
| `EZPOS_NATIVE_ORDER_SHIP` | `orders.ship` | Record manual courier handoff with a tracking number for a ready order without an existing shipment. |

Use the web workflow for expense settlement, manager overrides, journal edits, commission payouts, points adjustments, warranty claims, multiple packages, courier bookings, delivery, pickup, returns and COD collections. These devices never create a new sale or collect money from the fulfillment screen.

## Recovery and rollback

The local journal records the operation ID, action and expected cents or original order ID before sending. It omits expense titles, courier names and tracking numbers. After an interruption, reopen the same register as the same user and choose **Check previous expense or order**. The API returns the existing receipt or records **Not recorded** to prevent a late submission. Review the document before initiating another attempt.

Each write checks the current branch, identity, feature switches and permissions. An order action also verifies a signed revision and the allowed next state. The domain change, receipt and audit entry commit together. Replaying a receipt cannot resubmit a shipment or post another expense. Integration delivery jobs follow their existing queue and retry policies independently of financial recovery.

Disable the affected write switch first. Keep its read switch, the paired server, original signing configuration, receipt table and recovery route available through reconciliation. Do not clear SQLite to unblock a pending action. Disabling a feature preserves posted records.

## Verification record

- [Device integration tests](../../apps/api/src/test/deviceSessions.integration.test.ts) use the same branch fixture for web, Windows and Android. They compare sales, discounts, refunds, expenses, stock, drawer cash, customer receivables and supplier payables. A restricted reader sees only allowed measures. Another branch cannot see the order or expense.
- The integration test races submissions with different request keys for one external order, retries after dispatch and rejects a changed payload. It checks one sale, one stock deduction, one package, one shipment, a single shipped event and the operation audit trail.
- [Packaged Windows](../../apps/web-pos/e2e/office-pilot.spec.ts) loses a response after the expense commits. Recovery returns the one original bill and the daily total agrees. With finance enabled, the API test verifies one balanced journal entry and no payment.
- [Android SQLite tests](../../apps/mobile/test/office.test.mjs) cover restart, scoped recovery, incorrect acknowledgements, review, decimal input and storage failure. An API 36 emulator also processed, packed and dispatched one fixture order. Four receipts referenced one sale with one package, one shipment and an unchanged amount due.
- The isolated run covered 156 backend integration tests across 18 suites, including the optional reporting consistency test rerun with its mock enabled. Web verification covered 669 unit tests, 43 browser cases and a separate two-API concurrency case. The Windows package passed six unit tests and six end-to-end cases. The Android project passed 43 tests and exported a Hermes bundle.

The pilot used test data and manual tracking. No real courier, merchant database or production integration delivery was used. Physical-device validation and production rollout remain outstanding.
