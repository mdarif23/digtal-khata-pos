# Phase 11.2 · Payments and reversals

15 December 2026 · Connected internal pilot · All features off by default

This wave extends the [Windows pilot](phase-09-windows-pilot.md) and [Android checkout](phase-10-2-android-checkout.md) on the cloud API. The browser retains its checkout and reversal screens. Shop synchronization mode and disconnected checkout have no new tender or reversal permissions. Existing offline limits are unchanged.

## Test setup

Apply [native-trade-pilot.sql](../../apps/api/drafts/native-trade-pilot.sql) manually to an isolated migrated test database. Keep the existing installed-device and platform settings from [Phase 11.1](phase-11-1-register-operations.md). The register operations draft and switches are needed for the Phase 11.1 drawer and collection functions. The trade table is separate. No receipt backfill is required.

The trade table records the operation UUID, business, location, terminal, user, shift, keyed owner and request digests, action, receipt and creation time. The existing verified checkout JSON stores the original native shift ID for callback validation. Upgrade the API and all callback workers together before enabling split card or QR payments. An older finalizer cannot process the cash part. Keep the updated readers during rollback.

Set each required flag to `true` on the test API. Restart the API and sign in again. A bound terminal, full subscription access, an open shift owned by the cashier, `pos.view` and `cash_register.view` are required. The API reads current membership permissions.

| Flag | Enables | Conditions |
|---|---|---|
| `EZPOS_NATIVE_DUE` | Customer credit | Named customer, customer visibility, stock, server price and credit checks |
| `EZPOS_NATIVE_SPLIT` | Exact cash plus one other tender | Also enable the due, card or QR method used for the remainder |
| `EZPOS_NATIVE_CARD` | Hosted card checkout | Merchant has SSLCommerz hosted card enabled |
| `EZPOS_NATIVE_QR` | Bangla QR | Merchant has Bangla QR and required contact settings |
| `EZPOS_NATIVE_RETURNS` | Partial or full line return | Original completed counter sale, returnable base units and original tenders |
| `EZPOS_NATIVE_EXCHANGES` | Exchange one entire unreturned line for the replacement basket | Settled cash sale, exact cash difference and available untracked stock |
| `EZPOS_NATIVE_VOIDS` | Void an eligible counter sale | Cash or credit only, no prior refund, mandatory reason |

New sales and replacement baskets require `pos.create_sale` and `products.view`. Use standard untracked items. Use the staffed web workflow for manual price changes, credit overrides, damaged inventory, serial selection and complex return dispositions. A signed-in owner or manager with `sales.view` and `sales.return` or `sales.void` enters their own manager PIN for each reversal. Existing approval lockouts and business policies still apply.

## Cashier workflow

1. Open the shift. On Windows select **Payments & returns**. On Android add items, choose the customer if needed, get the server quote and select **Split, credit, QR or exchange**.
2. Choose a method. Enter just the exact cash portion or leave it blank for a single tender. Verify the remainder. Customer credit is posted as a receivable and can be collected later through Phase 11.1.
3. For card, the customer scans a QR link to the hosted checkout. For Bangla QR, scan with a supported payment app. Keep the cash portion separate until confirmation. Use **Check original transaction** to refresh. A customer screenshot, scan or gateway redirect cannot confirm payment. A verified provider result and a committed invoice are required.
4. For a return or void start with an empty basket. On Android use **Returns and voids**. Find the exact invoice at the current branch. For a return select one line and enter the resalable quantity in base units. The sale service accounts for previous returns and reduces outstanding credit before allocating a payout. Pay only the reported cash amount. Electronic refunds remain under review until the original provider payout is confirmed.
5. For an exchange put the replacement items in the basket first. Find the original invoice and select a whole line. Enter the signed cash difference. Positive means collect, negative means pay and zero means an even exchange. A different server calculation rolls back the operation. Retain both invoice numbers.
6. Verify the final drawer, invoice balance, stock and audit references before closing. A pending or review-state native gateway checkout blocks shift closure, including a close requested through the web POS.

## Recovery and rollback

Both clients write a scoped UUID to SQLite before sending. The local journal excludes the PIN, reason, customer and payment link. After interruption, reconnect to the same API as the same operator on that installation. Check the original transaction. Avoid sending a replacement payment or payout.

- A committed write returns its original receipt. A missing operation is cancelled under the same lock that the posting transaction uses, preventing delayed delivery.
- Provider recovery looks up the existing transaction. A pending result remains pending. Send mismatches and expired holds to finance review. On verified failure or cancellation return any unposted cash to the customer and check the drawer.
- A return awaiting electronic payout is already recorded. Do not restock again or replace the payout with additional cash. Recheck after finance resolves the original allocation.
- Turn off the affected flag to stop new starts. Keep the database, platform enrollment, signing key, callback, payment configuration, refund worker and receipt lookup available until all pending keys reconcile. Never clear local storage as a recovery step.

## Evidence

The [device integration suite](../../apps/api/src/test/deviceSessions.integration.test.ts) exercises both device identities, concurrent retries, disabled features, stale requests, PIN enforcement, original-invoice links, partial return limits, stock, drawer totals and simulated SSLCommerz verification. The test sends BDT 30 to the simulated provider for a BDT 40 sale with BDT 10 cash. A full return issues one BDT 30 card refund and records BDT 10 cash out. Checking the receipt again keeps the refund count at one. A separate BDT 40 Bangla QR sale verifies the full electronic amount.

The [packaged Windows scenario](../../apps/web-pos/e2e/trade-pilot.spec.ts) drops a committed split-sale response, reloads and checks one invoice, one return, BDT 50 remaining due and the restored quantity. [Mobile SQLite tests](../../apps/mobile/test/trade.test.mjs) cover restart, incorrect acknowledgements, failed storage, confidential fields and pending refunds.

On the Android API 36 emulator, a BDT 20 split sale posted BDT 5 cash and BDT 15 due. A manager-approved void returned BDT 5, removed BDT 15 from outstanding credit, restored the two items and closed with zero drawer variance. The original cancelled invoice retains its historical amount. The web customer due list excludes it.

The verification run passed 85 backend integration tests, 669 web unit tests, 43 browser scenarios, the two-API checkout race, 36 mobile tests, six desktop tests and four packaged Windows scenarios. The register and devices used synthetic data.

Live merchant settlement, physical devices, shop-server delivery and disconnected reversals remain outside this pilot. Production rollout remains on hold.
