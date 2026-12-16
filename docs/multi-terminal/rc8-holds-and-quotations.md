# RC.8 · Shared holds and quotations

16 December 2026 · Isolated lab · Production rollout on hold

RC.8 adds **Holds and quotations** to the installed Windows register and the Android phone register. Both use the branch's existing web records. [RC.6](rc6-baseline.json) remains frozen. The open PC demo retains its own database, applications and sales.

## Cashier guide

1. Sign in to the assigned register. On Android, open the shift. Use a connected register with no unresolved checkout.
2. For a standard walk-in basket, open **Holds and quotations** from the Windows toolbar or the Android basket. Enter a recognizable hold name and choose **Hold basket**. Check the hold number before pressing **Done**. The hold stores items only. It does not reserve stock.
3. With an empty basket, open **Holds and quotations**, search by name if needed, and select the hold. Check the items and choose **Open basket**. Review current prices and availability before taking payment. On the web use F2 to hold and F3 to retrieve.
4. For an estimate, choose the customer or walk-in, optionally enter notes and select **Review quotation**. Check the server total, then choose **Save draft quotation**. Saving the draft leaves the active basket in place. Clear it if the customer is leaving without a purchase.
5. Find quotations by number. Open one to see its lines, VAT, discount, total, status and notes. Authorized staff can mark it sent, accepted, rejected or cancelled when the current status allows. Confirmation updates the record only. It sends no email, SMS or payment request.
6. Use the web Quotations page for edits, printing and conversion into a linked sale. Do not collect a separate payment from the original basket if converting the same quotation.

The installed clients display up to 50 recent holds and 50 quotations per search. They accept up to 100 distinct untracked base-unit lines with whole quantities from 1 to 99,999. Use the web POS for packaging units, serial or batch selection, manually adjusted prices, and pricing that cannot be represented by the flat quotation model. Native holds require walk-in. Quotations support selected customers with customer viewing permission.

## Access and recovery

- The feature defaults off. The lab applied [native-baskets-pilot.sql](../../ezPosBackend/drafts/native-baskets-pilot.sql) only to the isolated test databases and used `EZPOS_NATIVE_BASKETS=true` with the relevant native platform switches. There is no production migration or change to existing offline allowances.
- The device endpoint verifies installation, business, branch, cashier, subscription and live permissions. It requires register view, POS view, sale creation and product viewing. Quotation read and creation rights are checked separately. Status changes require both. Device requests cannot supply a business, branch or unit price.
- The database commits a native mutation and its result in one transaction. Reopening **Holds and quotations** on the same installation and account recovers an unacknowledged result. A changed payload or another installation cannot replay the key. After acknowledging, the active cart follows normal register behavior. Acknowledgment and local cart display are separate steps. The drill covered interruption before acknowledgment.
- Only a successful claim restores a hold. A competing register, expiry or unsupported item prevents native retrieval. The web register also waits for a successful delete before restoring and prevents an occupied cart from being overwritten. If the web loses that response, check the branch list and other registers before rebuilding anything. The native result journal does not cover the browser.
- Quotation save rechecks the reviewed prices. A concurrent edit, expired offer or stale status transition requires fresh review. The web quotation service retains ownership of final conversion and checkout.
- Recovery requires the same server signing secret and original device identity. Do not clear the app or rotate credentials during a recovery drill.

## Validation

| Area | Result |
| --- | --- |
| Web | 672 unit tests and 10 browser cases passed, including F2 and F3 followed by payment, lost replies, storage failure and cashier isolation. |
| Installed services and web integration | 27 passed with no skips, including competing claims, replay, a web-created hold restored on Android, price changes, role and branch restrictions, disabled access, status conflicts and single web conversion. |
| Shared packages | 19 passed. Import boundaries, runtime dependencies and type declarations passed. |
| Windows | 13 desktop tests and 2 packaged tests passed. Created a draft, held the basket, reopened the quotation, marked it sent and retrieved the basket. The replacement run finished 20 checkouts and checked 22 recorded sales. Upgrade and rollback between RC.7 and RC.8 preserved the journal. |
| Android | 56 automated tests passed. The Android 36 x86_64 emulator created a BDT 10 draft, marked it sent and ran two hold and retrieval cycles across the initial and final RC.8 builds. Both recovered a claimed basket after a forced app restart before opening it. |
| Reconciliation | Six native operations acknowledged. No holds or pending basket results remained. One unconverted quotation, two cash invoices, two payment keys, two drawer entries and two inventory movements. Closing count BDT 20, difference BDT 0, stock 30 to 28, no reservations or hardware commands. |

The 799 automated cases exclude the emulator walkthrough. Backend, POS, desktop and mobile TypeScript checks passed. The final Windows payload matched 73 files and 375 offline assets. The Android lab signature and source map passed verification. The frozen verifier matched 2,728 files. Both retired profiles' originals, sealed copies and receipt evidence matched using the original Windows temporary directory. No retired profile was launched.

## Build evidence

The isolated root is `D:\ezposzcode\c8lab`. See `proof-hashes.json`, `source-hashes.json`, `android-reconciliation.log`, `pilot-final.log`, `win-final.log` and `web-final.log`. The RC.8 database, API and emulator were stopped after testing.

| Test artifact | SHA-256 |
| --- | --- |
| Unsigned Windows 0.9.1-rc.8 per-user installer | `810c109d6e7a8871c5892134282fed61b60c0a61effa59d4e1705ff87f732d0e` |
| Android 0.10.0-rc.8 x86_64 APK with test signing and local TLS trust | `fca3bd7e6a3ceaf3ce09599eb553e9dd4ef08c035c0868d8f70437b39e26a1d3` |

These builds target the lab. Hardware acceptance, production signing, live payments and deployment remain deferred. No rollout authorization was granted.
