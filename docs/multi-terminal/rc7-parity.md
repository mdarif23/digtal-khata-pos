# RC.7 checkout comparison

16 December 2026 · Isolated software lab · Production rollout on hold

RC.6 remains the [frozen baseline](rc6-baseline.json). RC.7 is a separate test build. The comparison used the web register as the reference and looked at cashier tasks, device permissions, recovery and the boundaries of the native pilot. It does not certify every administrative screen, peripheral or live provider.

## What a cashier can do

| Task | Web POS | Windows register | Android phone register |
| --- | --- | --- | --- |
| Find a product and check stock | Search, barcode and inventory updates | Shared catalog with manual **Refresh stock** when the basket is empty. No web event stream. | Search or scan. RC.7 shows branch stock in base units to users with inventory permission. Search again to refresh. |
| Edit a basket | Quantity, discounts, tracked items and other adjustments | Shared cart. Advanced trade requires a standard basket without manual adjustments. | Tap the quantity to edit or remove a line. **Clear basket** asks for confirmation. Whole units and configured packs only. No batch or serial selection. |
| Choose or create a customer | Search, add, balances and purchase suggestions | Choose existing customers. Use **Register → New customer** before adding items when enabled and permitted. No web loyalty, balance or Buy again requests. | Choose a customer or use the optional register tools for creation. No web purchase suggestions. |
| Park a sale or issue a quotation | Hold, retrieve and save a quotation with permission | No general holds or quotations. The register no longer offers blocked controls or shortcuts. | Optional phone handoff to Windows. No general web hold or quotation workflow. |
| Take payment | Web payment methods and server review | Cash in the standard payment dialog. Optional connected trade tools for other supported methods. | Server review now includes subtotal and any discount alongside VAT and total. Cash or optional connected trade tools. |
| Review receipts | Sales history and receipt tools | Saved receipts and reprint tools | **Recent cash receipts** shows up to 20 confirmed connected cash payments for this account and register. Offline and trade records remain separate. |
| Recover after a disconnect | Existing web queue and checkout recovery | Recover the original SQLite request. New disconnected sales remain disabled. | Recover the original payment or use a previously reserved offline basket within the approved limits. |
| Manage the shop | Full web back office | Optional scoped inventory, reports and orders | Optional scoped inventory, reports and orders |

**Stock is a snapshot.** It includes units that may be reserved. A stock number does not grant an allowance. The server still checks eligibility at checkout. On older servers the new optional stock and price fields are omitted. The server total remains authoritative, including for VAT already in the selling price.

The existing [register operations](phase-11-1-register-operations.md), [payments and reversals](phase-11-2-payments-and-reversals.md), [inventory](phase-11-3-inventory-and-procurement.md) and [reports](phase-11-4-reporting-and-commerce.md) switches and permissions remain in effect. No new migration, device route permission, payment method or offline limit was introduced.

## Evidence

| Check | Result |
| --- | --- |
| Web | 672 unit tests across 132 files and 10 browser cases passed. The browser checks cover checkout, the web-only controls, a lost reply, storage failure, cashier isolation, card recovery and queue recovery. |
| Backend | 18 integration tests passed with no skips. They included contention for the last unit across all three clients, duplicate replay, native payments and reversals with a mock provider, reservations and report reconciliation. |
| Android access | The same variant had 30 units at the assigned branch and 90 elsewhere. One pack of six and one piece left 23. A branch override was rejected and a cashier without inventory permission received no quantity. |
| Android app | 56 tests passed. In a fresh Android 36 x86_64 emulator, edited one piece to three, paid BDT 30, cleared a new basket, then sold one piece for BDT 10. Reopened the earlier receipt. Two invoices, two payment keys, two payments, two drawer entries and two movements reconciled. Stock went from 30 to 26. The shift closed at BDT 40 with zero difference and no hardware commands. |
| Windows app | 13 desktop tests passed. The packaged register refreshed a changed catalog entry, blocked refresh with a basket, omitted unsupported shortcuts and recovered a sale after interruption. The replacement profile completed 20 checkouts. The database check found 22 sales in all and 3 of 25 units left. |
| Package checks | The installer payload matched all 73 staged files and 375 web assets. The APK v2 signature and the map of 672 Android sources passed the lab checks. The desktop packaging test now includes the lockfile and rejects an unexpected mandatory peer. |
| Upgrade and rollback | Both Windows end-to-end tests passed. Switching between copies of RC.6 and RC.7 preserved committed cash and the original queued sale. Across three closes the test recorded BDT 300 and no pending sale. |

TypeScript checks passed for the backend, web, Windows and Android projects. The final test runs cover 771 automated cases. The emulator walkthrough is counted separately.

The original backups, sealed copies and receipts of both retired Windows profiles matched their evidence records. The RC.6 verifier matched 2,728 files. The upgrade drill uses a copy of the frozen executable and temporary profiles. The separate PC demo is outside this test run.

### Lab artifacts

The lab root is `D:\ezposzcode\c7lab`. The `candidate` folder contains the unsigned per-user Windows test installer and the emulator-only APK with a lab key and temporary local TLS trust. Neither package is for production. The Android API runs only during the drill. The APK cannot use the separate PC demo as configured.

| Artifact | SHA-256 |
| --- | --- |
| Windows 0.9.1-rc.7 installer | `47a6076f73fc748d04f3dce354b823e5e4107b6cd718dad1578fc6c71bc5b354` |
| Android 0.10.0-rc.7 lab APK | `b1f4848b3bcaa79eacdc0892cb72c8379b57c567a7c38ac636d75ed2df840e57` |

## Remaining work

1. Prioritize shared hold and quotation support with ownership, permissions and replay protection. Keep those workflows on the web until supported.
2. Bring tracked product selection and broader receipt search to Android with branch and cashier access checks. Preserve separate pending-payment recovery.
3. Compare loyalty, store credit and customer purchase history against the native permissions before adding access. Keep advanced administration and settlement on the web.
4. Defer [physical acceptance](rc6-hardware-acceptance.md), real payment-provider checks, production signing and rollout. The software drills do not clear those gates.
