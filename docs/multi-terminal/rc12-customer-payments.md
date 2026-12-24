# RC.12 · Customer payments and counter transaction history

22 December 2026 · Isolated software lab · Hardware deferred · Production rollout on hold

RC.12 builds on [RC.11](rc11-android-customers.md), published to development as `c94bdaf3`. The separate PC demo, [frozen RC.6 baseline](rc6-baseline.json) and retired profiles retain their existing files and configuration.

## Cashier guide

1. Sign in as an authorized owner and open a shift. Choose a named customer and check the account in **Customer balances and Buy again** on Windows or **Balances and Buy again** on Android.
2. Add standard untracked products. Open **Payments & returns** on Windows. On Android, tap **Get server quote**, then **More payments and exchange**.
3. Choose **Redeem loyalty points** or **Pay with store credit**. Leave the cash portion blank to cover the full price with one balance. When split payments are enabled, enter the exact cash collected to pay the remainder with one balance.
4. Check the customer name and ID, amount and, for points, the quantity, rate and program limits. Confirm once. If a response is lost, reopen the register with the original account and use **Check original transaction**. Keep the original key until the outcome is known.
5. Select the customer again and reopen the panel. Under **Transaction history**, review invoice numbers, branch-local times, status, original totals, tenders, refunds and outstanding amounts. **Older transactions** loads the next ten sales. Use **Latest transactions** on Windows or **Refresh latest** on Android to return to the latest page.

This history covers the selected customer's counter sales at the assigned branch. It excludes delivery orders, other branches, contact information and payment references. It is a sales history. Manual account adjustments and full account statements remain in the web back office.

## Lab setup and controls

- Use the connected [native trade pilot](phase-11-2-payments-and-reversals.md) with the appropriate Windows or Android installation and customer lookup switch. Enable `EZPOS_WINDOWS_CUSTOMERS` or `EZPOS_ANDROID_CUSTOMERS` for the customer panel.
- Apply [native-customer-payments-pilot.sql](../../apps/api/drafts/native-customer-payments-pilot.sql) **only in the isolated lab** after [native-trade-pilot.sql](../../apps/api/drafts/native-trade-pilot.sql). The draft widens the receipt action constraint while preserving existing receipts. It stays outside regular migrations.
- The new switches `EZPOS_NATIVE_CUSTOMER_PAYMENTS` and `EZPOS_NATIVE_CUSTOMER_HISTORY` both default off. The payment switch also requires the validated draft constraint. Exact cash splits require `EZPOS_NATIVE_SPLIT`.
- The initial pilot limits spending to owners with full access and current register, POS, sale, product, customer and ledger permissions. Redemption also requires loyalty viewing permission and an active program with a positive rate. History requires owner-level financial access and sales visibility. Staff do not receive the transaction list. No new offline allowance or shop replication capability was added.
- Windows and Android use the existing web sale transaction. It verifies the current price, stock and customer. The native operation checks the assigned shift and binds the reviewed point quantity to the program rate under a database lock. The transaction commits the payment, ledger, stock, drawer, audit and recovery receipt together. SQLite keeps the scoped operation key without storing the customer ID or item list in the trade journal.
- Shared ledger fixes reject one-cent or one-hundredth-point shortfalls, re-read the loyalty balance after waiting on concurrent ledger locks, and exclude expired batches before the scheduled sweep. Existing web payment and refund workflows remain available.
- To pause new activity, turn the switches off, restart the lab API and refresh the clients. Keep the receipt constraint and table intact so the original installation can recover existing operations. Use the web workflow for reversals involving these tenders.

## Validation

| Area | Passed | Coverage |
| --- | ---: | --- |
| Web and Windows renderer | 675 | 672 existing cases plus Windows payment review, confirmation and older history |
| Browser | 11 | Customer views, checkout, storage failure, lost replies, cashier isolation and queue recovery |
| Backend | 87 | Ten PostgreSQL suites covering installed devices, web loyalty, store credit, expiry, customer intelligence, stock, quotations, holds and pilot reconciliation |
| Android | 61 | Includes SQLite restart after lost replies and rejection of inconsistent receipts |
| Desktop | 13 | Desktop journal, recovery, pairing and packaging checks |
| Packaged Windows | 4 | Customer payments and history, due collection, split sales and returns, register replacement and tracked stock |
| Shared | 20 | Checkout rules, contracts and boundaries |
| **Total** | **871** | Repeated tests and the emulator walkthrough are excluded |

The Windows and Android API cases covered full credit, loyalty plus cash, a stale point quantity, expired points, missing customer, wrong shift, overdraft, duplicate delivery and recovery with features disabled. Each platform competed with a web sale for the same points and the same store credit. Each race produced one successful sale and one conflict. Eleven purchases paged as ten plus one with no duplicate invoice.

The Android 36 x86_64 emulator started with 35 points, BDT 20.50 credit and 30 units. It spent four points worth BDT 8 plus BDT 2 cash on INV-2026-000001. **Buy again** added the same product for INV-2026-000002, paid entirely with BDT 10 store credit. English and Bengali history showed both invoices. The final database check found 31 points in both the ledger and batches, BDT 10.50 store credit, 28 units, zero reserved and no outstanding debt. The only drawer sale entry was BDT 2. The counted shift closed at BDT 2 with zero difference and no hardware commands. The operator signed out.

### Packaged Windows rehearsal

The [customer payments test](../../apps/web-pos/e2e/customer-payments-pilot.spec.ts) launched the executable extracted from the verified RC.12 installer with a fresh temporary profile. It used a loopback API, the disposable PostgreSQL database and the same customer payment rules as Android. The test paired a new counter, opened with BDT 100 and checked that a new customer had no branch sales.

1. On a BDT 100 sale, the operator selected 40 points worth BDT 80 plus BDT 20 cash. The test discarded the successful API response after the sale committed and interrupted Electron. The reopened register resumed its protected session, recovered the original receipt and cleared the basket.
2. **Buy again** added the same item. The operator paid BDT 100 from BDT 120.50 of store credit. The history listed both invoices, newest first, with all three tender amounts.
3. A third BDT 100 purchase exceeded the remaining BDT 20.50 credit. The register rejected payment and retained the basket for correction. The operator cleared the unsold basket and closed the shift at BDT 120 with zero difference.

The database showed two distinct invoices with matching operation keys, two recovery receipts, one BDT 20 drawer entry and no outstanding amount. The ledger and point batches both showed 15 points left from 55. Stock and batch quantity both fell from ten units to eight. The rehearsal issued zero hardware commands. The installed PC demo and both retired profiles were outside this run.

The other packaged tests recovered a due collection, confirmed an intentionally short count of BDT 144 against BDT 145 expected, recovered a split sale and approved a partial return. The replacement drill completed 20 checkouts on a fresh profile, exercised quotation conversion and tracked stock, and reconciled 24 invoices across two shifts. Both shifts closed with zero difference. No runtime fix or replacement build was needed.

To repeat the payment rehearsal, set `EZPOS_PILOT_EXE` to the extracted executable in an isolated Playwright environment with the disposable `ezpos_test` database. Enable native enrollment, the Windows pilot, Windows customers, native cash, native split and both RC.12 switches. Run `npm run test:e2e -w pos -- customer-payments-pilot --workers=1 --trace=off`. Use new test accounts and disposable profiles only.

## Build and evidence

The Windows build pins the packaging dependency `plist` to 5.0.1. Clean installs, XML round-trip, packaging imports, NSIS preflight and the unsigned build passed. Workspace, Android and desktop dependency audits each returned zero findings. Backend, POS, Android and desktop TypeScript checks passed.

The lab is at `D:\ezposzcode\c12lab`. The original 21 changed files matched `source-hashes.json`, and the original artifacts matched `proof-hashes.json`. See `android-walkthrough.log`, `reconciliation.log`, `verified.log` and `retired-evidence-diff.log`. The Windows follow-up records the additional packaged test and checks in `windows-proof-hashes.json`, `win-suite.log`, `windows-reconciliation.log`, `win-webunit.log`, `win-browser.log` and `retired-win-check.log`.

| Lab candidate | SHA-256 |
| --- | --- |
| `candidate/ezPos Pilot Setup 0.10.0-rc.12.exe` | `98124405bc96b22c39a9a74d042ee9e8bd3f26666a4abb43e2b12b96048b62a5` |
| `candidate/ezPos-0.10.0-rc.12-lab-x86_64.apk` | `0a31c51d30e92990b9c602f8fc581a5bdc75980ce5e62bd86df4239e48481e16` |

The unsigned Windows installer matched all 73 staged files and included 375 offline assets. The Android APK passed v2 signature verification with a test key and targets the temporary emulator-only HTTPS endpoint. The lab API was stopped after the walkthrough. Neither build is approved for distribution.

All 2,728 RC.6 files matched. The original retirement verifier still reports five absent empty cache directories per profile. The comparison log matches RC.11 byte for byte. Both sealed trees, all 66 original files per profile, recovered receipts, metadata and sidecars matched the references. Neither retired profile was opened in the application or modified.
