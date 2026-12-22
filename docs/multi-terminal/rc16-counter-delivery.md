# RC.16 connected delivery and sale charges

RC.15 `83a346e7` is the starting point. This is an isolated pilot with synthetic shops, a Windows package and an Android emulator. Hardware acceptance and distribution signing remain deferred. Production rollout is on hold.

## Checkout comparison

| Cashier task | Windows | Android |
| --- | --- | --- |
| Deliver a cash sale | The shared web payment form now works with the installed server. The control is hidden when the capability is unavailable. | **Delivery and charges** lists the business’s active zones, base rates and free-delivery thresholds. Choose a recipient or use counter pickup. |
| Add a packing or service charge | Use the existing **Add charges** control. The register now checks the charge lines before clearing a pending payment. | Add or remove up to 20 named charges. Emptying the basket clears the extras. Changing customers clears the recipient. |
| Review fees | The server checks the zone rate and reviewed total before posting. | The signed cash quote binds the basket, recipient, charges, zone and fee. A free delivery keeps an explicit zero fee. |
| Recover a payment | Retry the original checkout after an interruption. A completed or rejected request no longer needs its delivery address in the local operation record. | Recover the original signed payment from the same account. A wrong fee or charge label leaves it pending. |
| Look up a delivery receipt | Both installed clients now include counter deliveries under the existing register or branch permissions. | The receipt shows the separate charge lines and delivery fee. Contact details and address are excluded from receipt history. |

## Lab setup and cashier checks

Enable `EZPOS_NATIVE_DELIVERY=true` on the disposable cloud API with the existing platform, register, enrollment and cash switches. Use the existing native baskets and receipts switches for history. This capability is disabled by default. No new production schema or migration is needed.

1. Sign in, open a shift and use an active delivery zone belonging to the business. On Android, enter a charge name and amount and tap **Add charge** before applying. On Windows, choose **Deliver this sale** in payment.
2. Review the name, mobile, address, zone, discount, VAT, separate charges and final total before collecting cash. The existing web rules determine the delivery threshold using the merchandise subtotal. Packing and delivery are outside the discount.
3. If a rate changes before payment, return to the basket and request a new quote. After an uncertain reply, use recovery on the original register. Check the original invoice before collecting any more money.
4. Use **Receipt history** to compare the delivery fee, named charges, invoice time and cash. The history list and detail now interpret the stored UTC purchase timestamp consistently.

Delivery is limited to connected cash checkout. Counter delivery does not dispatch a courier in this rehearsal. Do not transfer the delivery basket into offline reservations, holds, quotation conversion, handoff, advanced tenders or exchanges. Delivery reversals remain outside native trade tools. The [RC.15 offline rules](rc15-offline-pricing.md) remain in effect. Remaining checkout differences include fractional weight entry on installed tills, permission-based price overrides and additional payment methods for deliveries.

## Results

- **Windows** confirmed BDT 100 in goods, BDT 5 packing and BDT 30 delivery. After a lost response and a rate increase to BDT 50, retry returned the original BDT 135 invoice and BDT 15 change from BDT 150. One sale, one packing line and one stock deduction were recorded.
- **Android** rejected the old BDT 52 quote after a rate increase. There were zero sales and both stock balances were still 30. The refreshed quote combined BDT 20 in goods, a BDT 3 bundle saving, BDT 5 packing and BDT 35 delivery. One invoice for BDT 57 was confirmed. Each stock balance was 29 and the drawer difference was zero. The receipt list, detail and paid receipt showed the same time after the timestamp correction.
- All 2,728 RC.6 hashes matched. Both retired profiles matched the prior comparison of sealed evidence, all 66 original files per profile, recovered receipts, metadata and sidecars. The strict verifier still flags the same five missing cache directories per profile. No evidence was changed.

## Regression checks

| Check | Passed |
| --- | ---: |
| Backend integration across 16 suites | 175 |
| Web POS unit and component tests | 677 |
| Web browser scenarios with native features disabled | 11 |
| Shared packages and boundaries | 23 |
| Native allowance conformance | 4 |
| Windows unit and storage checks | 14 |
| Android unit and storage checks | 65 |
| Packaged Windows scenarios | 7 |

The backend build and all client type checks passed. Browser coverage included checkout recovery, a lost card start, cashier changes, queue restart and multi-tab exclusion. The Windows installer extraction matched all 73 application files and 375 offline assets. The APK signature verified. The final timestamp change was checked by backend integration, then by reloading receipt history on the Android emulator.

## Test packages

These lab files need the isolated API for login. They are unsuitable for distribution.

| Artifact | SHA-256 |
| --- | --- |
| Windows x64 unsigned installer | `a541e9011d95cd172ef6adb973c0a30b2a06902928e865030311998eb7b5eaa0` |
| Android x86_64 emulator APK with lab signature and TLS configuration | `4a9c2d13e6d7a20891d4752ac7fd6b121a9309d56f66e9635c33147b8cdb4469` |
