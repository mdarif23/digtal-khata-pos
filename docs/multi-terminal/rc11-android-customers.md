# RC.11 · Android customer balances and Buy again

22 December 2026 · Isolated software lab · Hardware deferred · Production rollout on hold

RC.11 brings the [RC.10 Windows customer lookup](rc10-windows-checkout.md) to Android. The server shares the balance and purchase queries across both clients. The existing web checkout, PC demo and [frozen RC.6 baseline](rc6-baseline.json) retain their settings.

## Cashier guide

1. Open a connected shift. From the empty phone register or the basket, tap **Walk-in · choose customer** and select an existing customer.
2. Open **Balances and Buy again**. Owners can review outstanding debt, the credit limit when configured, remaining credit, store credit and loyalty points. Use **Refresh** to read the latest values. Both English and Bengali are available.
3. Tap **Add to basket** on a previous purchase. For an eligible batch product, choose a current batch. Review the basket, request **Get server quote** and confirm payment as usual. A suggestion alone never submits a sale.
4. Return to the basket to change customers. Leaving the panel clears its contents. Changing customers discards the previous quote.

## Access and limits

- `EZPOS_ANDROID_CUSTOMERS` defaults off. Only the isolated API enabled it. The lookup needs the Android reads and checkout settings, a verified terminal, a matching open shift, full subscription access and current register, POS, sale, customer and product permissions. Offline checkout and shop replication do not serve these balances.
- `POST /api/auth/device/android/customer` accepts a customer ID, shift ID and optional variant ID. The server determines business and branch from the session. The panel keeps its results in memory. No schema change was required.
- Business-wide balances are read-only. The shared service checks the owner wildcard and the relevant ledger or loyalty permission. Staff receive no financial figures. Redemption, adjustments and offline credit spending are outside this change.
- Buy again requires advanced reports. It considers the last 50 completed branch purchases and shows up to eight eligible variants. Fully returned lines, unavailable items, weighed items and serialized products are excluded. Batch items require tracking access. The server rechecks purchase eligibility and fetches the exact current catalog item on add. Previous prices, quantities and batch assignments are never copied.

## Dependency checks

The workspace lock now resolves `parse5` 8.1.1. The Android project pins `plist` 5.0.1 under `simple-plist` and keeps Expo 55. Clean lab installs, XML read/write, loading `xcode`, Expo prebuild and the Android release build passed. Both workspace and mobile npm audits reported zero vulnerabilities.

## Validation

| Area | Passed | Coverage |
| --- | ---: | --- |
| Web POS | 683 | 672 unit tests and 11 Playwright cases with native pilot settings off, including checkout and recovery |
| Backend | 60 | 49 installed-session, stock, hold, pilot and quotation cases plus 11 customer intelligence cases |
| Android | 59 | Mobile automated suite including changed repeat items and basket limits |
| Shared | 20 | Contracts, checkout rules and package boundaries |
| **Total** | **822** | Emulator walkthrough counted separately |

Backend and web builds and backend, web and mobile TypeScript checks passed. The installed-session suite covered the disabled feature, shift mismatch, permission changes, limited staff access and changing stock and price. Windows used the shared service in backend tests. This run did not repackage Windows.

### Android emulator

The isolated Android API 36 x86_64 emulator initially stopped responding during startup. After a restart, the operator signed in, opened a zero-cash shift and verified English and Bengali customer views. The first customer had BDT 10 outstanding against a BDT 250 limit, BDT 240 available, BDT 20.50 store credit and 35 points. Switching to a second customer showed zero balances and no prior purchases.

The product price changed from BDT 10 to BDT 12.50 after suggestions loaded. Adding it produced a one-unit quote for BDT 12.50. Only the original invoice existed before confirmation. The final database check found two distinct invoice keys, BDT 22.50 billed, BDT 10 due, one BDT 12.50 cash entry, 28 units remaining from 30 and zero reserved. Points and store credit were unchanged. The shift closed at BDT 12.50 with zero difference and no hardware commands. The operator signed out. The emulator, API and lab database were stopped.

### Evidence and candidate

The lab is at `D:\ezposzcode\c11lab`. See `source-hashes.json`, `proof-hashes.json`, `android-walkthrough.log`, `reconciliation.log` and `retired-evidence-diff.log`. All 14 changed source, test and dependency files matched the isolated checkout. The four mobile source files also matched the APK build tree.

All 2,728 frozen RC.6 files matched. The original retirement verifier still reports five absent empty cache directories per profile. Its comparison log matches RC.10 byte for byte. Both sealed trees, all 66 original files per profile and both recovered receipt sets matched their references. Neither retired profile was launched, restored or modified.

The test-signed release build `candidate/ezPos-0.10.0-rc.11-lab-x86_64.apk` targets only the emulator and its isolated TLS endpoint. APK v2 signature verification passed. It requires the lab API to be running. It is unsuitable for distribution or physical-device acceptance.

SHA-256 `04ae59e23527e1b70175fb26bf14ec7b264f8943e1f51392928e96c706a8e59e`
