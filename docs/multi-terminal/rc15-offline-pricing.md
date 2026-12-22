# RC.15 offline cash pricing and recovery

Isolated lab only, based on RC.14 `84d1d8ce`. Production rollout stays on hold. Physical equipment, signing for distribution and acceptance on real devices remain deferred. Never point these builds or the lab flags at a live shop.

## Cashier workflow

1. Sign in on the original installed terminal, open the approved shift and build a walk-in basket while connected. On Windows choose **Offline cash** and **Reserve basket**. On Android choose **Review basket** and **Reserve one offline basket**.
2. Review the reserved unit prices, automatic offers, savings, VAT, total and expiry. Prices are fixed for that one reservation. Return unused reservations from the original profile and sync to release capacity. Never recreate a reservation whose response is uncertain.
3. Choose **Take cash** and enter the amount once. A saved payment is already collected. Keep the profile and receipt key if an invoice is missing. A cold restart requires online access verification before taking new payments.
4. Reconnect on the same installation, branch and cashier. Use **Sync receipts** on Windows or **Sync now** on Android. Check the invoice and change, verify that no requests, returns or payments are pending, then reconcile the drawer. An unconfirmed payment or a rejected upload needs investigation before closing. Never delete the profile or resell the basket.

## Pilot boundaries

- Use the existing optional `ezPosBackend/drafts/android-offline-pilot.sql` only on a disposable cloud database. Both clients share its stock and outstanding-value accounting. No production migration is required. Enable native enrollment, the platform register and cash features, `EZPOS_NATIVE_PRICING` for automatic offers and the applicable opt-in flag (`EZPOS_WINDOWS_OFFLINE` or `EZPOS_ANDROID_OFFLINE`). Grant the named operator, installation and terminal a short server approval. Pausing new grants allows recovery under valid access.
- [Approved limits](checkout-ownership.md) remain BDT 2,000 per basket, BDT 10,000 per device and BDT 20,000 per branch. The earliest applicable expiry wins, including the four-hour limit and branch midnight. Expiry, restart and logout do not return stock.
- Only whole, untracked base units and walk-in cash qualify. Manual discounts, overrides, coupons, usage-limited offers, loyalty, store credit, QR, card and due payments require a connection. A reservation fixes the server-approved automatic offer. New sales use current terms.
- New version 2 grants store the original line pricing, price-list attribution, automatic promotion allocation and tax rules on the server. The app receives the display breakdown and an opaque price reference. It can submit cash, time, reference and reviewed total. It cannot provide a replacement price. Legacy Android grants retain their original protocol. Do not assume version 2 recovery can reconstruct pricing missing from an older ticket.
- Both apps use the same SQLite transaction to debit the local budget, record cash and mark the payment pending. Upload uses the original operation key. Resolution follows durable local invoice storage. If a product becomes ineligible, permissions change or facts disagree, retain the receipt for review.

## Isolated rehearsals

- The Windows package reserved a BDT 160 bundle at BDT 140, accepted BDT 150 and showed BDT 10 change. The test altered the catalog and disabled the offer, dropped the successful upload reply, interrupted the process, resumed and retried. The database showed one sale, one promotion use and one unit deducted per line.
- The Android emulator reserved tea and a bun at BDT 17 with BDT 3 savings. With the API stopped, exact cash persisted through a forced process stop. Both catalog prices changed from BDT 10 to BDT 44 and the offer was disabled. Reconnection confirmed one invoice at BDT 17. The drawer closed with zero difference and each stock balance went from 30 to 29.
- All 2,728 RC.6 file hashes matched. The strict retirement check still reports the five previously missing cache directories in each original profile. The comparison with RC.14 matched the sealed trees, all 66 original files per profile, recovered receipts, metadata and sidecars. No evidence was repaired or rewritten.

## Regression results

| Check | Passed |
| --- | ---: |
| Backend integration across 16 suites | 174 |
| Shared packages and boundaries | 23 |
| Android unit and recovery | 64 |
| Windows unit and storage | 13 |
| Cross-platform allowance conformance | 4 |
| Packaged Windows scenarios | 6 |
| Web POS tests | 677 |
| Browser scenarios with native features disabled | 11 |

The backend, web POS and both installed clients passed type checks. The Windows installer extraction matched all 73 application files and 375 offline assets. The Android package signature verified. The browser checks included checkout, lost payment replies, queue recovery and multi-tab exclusion. The initial internal pilot recovery test exposed a package resolution failure in the CommonJS test loader. The shared package now provides a default export condition for the same built entry point. The rerun passed without skips.

## Lab artifacts

The Windows installer is unsigned. The Android APK is an x86_64 emulator build with a lab signing key and isolated TLS configuration. The temporary lab API must be running for sign-in. Neither file is a distribution build.

| File | SHA-256 |
| --- | --- |
| ezPos Pilot Setup 0.10.0-rc.15.exe | `4cf5a7974455927a6925f5f97dcfa938551c431bd891bd579cc9da29ed80d5cc` |
| ezPos-0.10.0-rc.15-lab-x86_64.apk | `95b9ca459c0110f64795db36bf90a35920090952881139023fb4ce4bf0a5a5e6` |
