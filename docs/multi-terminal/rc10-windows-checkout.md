# RC.10 · Windows stock selection and customer tools

16 December 2026 · Isolated software lab · Hardware deferred · Production rollout on hold

RC.10 extends [RC.9](rc9-native-checkout.md) on the installed Windows register. The existing PC demo, Android application and [frozen RC.6 baseline](rc6-baseline.json) retain their versions. Only the RC.10 lab used the new Windows settings.

## Cashier guide

- **Batch items** · Add the product, use **Choose batch** on its cart line and select the batch by number, ID, expiry and available quantity. Choose one batch per variant. Return to the line to change it.
- **Serial items** · Select the product, search by serial number and select individual units. Selections survive searches. Click a selected number to remove it. Choose **Apply serials** to set the quantity. Use **Serials** on the cart line to revise the list.
- **Payment** · Review the product quantities and identifiers before taking cash. A tracked sale requires an assigned open shift, a current price review and connected stock in whole base units. If stock changes, refresh the selection. For an interrupted payment, recover the existing request before starting a new sale.
- **Returning customers** · Select a customer, then open **Customer balances and Buy again**. Eligible users can see recent products at this branch and add one unit at today's price. A repeat purchase of a batch item still requires an explicit selection. Choose the panel again to close it. Reopening refreshes its data.

## Access and boundaries

The new `EZPOS_WINDOWS_TRACKING` and `EZPOS_WINDOWS_CUSTOMERS` settings default off. Both require the Windows pilot, an authenticated installation, full subscription access and current register, sale, POS and product permissions. The lookup accepts no business or branch override. It uses the assigned location. No production schema change was made.

The Windows and Android stock pickers share eligibility queries for expiry, holds, recall and unrestricted quantity. Windows requires inventory viewing permission. Stock search returns 20 rows per page. The sale transaction checks the exact batch or up to 100 distinct serials per variant before recording the invoice. A restricted lot, sold or reserved serial, changed quantity, duplicate selection or invalid shift prevents commitment. The existing SQLite payment recovery path remains in use.

Customer lookup requires customer viewing permission. **Buy again** uses the existing advanced reports entitlement and web recommendation rules. It returns up to eight eligible products for this location. Business-wide financial values require owner access and the relevant ledger or loyalty permission. The response excludes contact details and full purchase records. Missing access does not create a zero balance.

### Remaining differences from the web POS

| Task | RC.10 boundary |
| --- | --- |
| Tracked stock | Connected cash only on Windows. Use the web workflow where supported for pack conversions, other tenders, tracked quotations, markdowns or policies requiring exact label scans. |
| Loyalty and credit | Windows shows points, store credit, outstanding balance and available credit to authorized owners. Redemption, adjustments and detailed ledger management remain on the web. |
| Repeat purchases | Windows adds an eligible individual product. Bundle suggestions and broader purchase history remain on the web. Android retains the RC.9 customer interface. |
| Offline and equipment | No new disconnected Windows sales or changes to offline allowances. Physical scans, printing, drawers, live providers, production signing and deployment remain deferred. |

## Validation

The 827 automated cases below count each passing case once. Repeated Windows rehearsals are excluded from the total.

| Area | Passed | Scope |
| --- | ---: | --- |
| Web | 683 | 672 unit tests and 11 browser cases with the new native settings off, covering checkout, recovery and customer history. |
| Backend | 52 | 28 installed-session, pilot, hold and quotation tests, 21 batch and serial tests and three customer intelligence tests. Includes permission revocation, stock changes, expiry, duplicate serials and same-key payment recovery. |
| Shared code | 20 | Contracts, checkout rules and package boundaries. |
| Windows | 15 | 13 unit tests and two packaged application scenarios covering customer lookup, selected stock, receipt recovery, replacement and RC.9 upgrade and rollback. |
| Android | 57 | Existing mobile automated suite. No new Android package or device run. |

Backend, web, Windows and mobile TypeScript checks passed. The unsigned per-user installer was extracted and compared against all 73 staged payload files. Its archive contains all 375 expected offline assets. The lab exercised the extracted application using temporary profiles.

### Cash and stock

The tracked invoice was BDT 300 for one unit from WIN-SECOND and serials WIN-SN-1 and WIN-SN-3. The earlier WIN-FIRST batch kept both units. WIN-SECOND had one left and WIN-SN-2 remained in stock. The cashier reopened the customer panel and added the previous purchase to a new cart. The drill recorded 24 distinct invoice keys, 24 payments and 24 register sale entries for BDT 2,600 with zero due. One quotation converted. The first verification query had a SQL delimiter error. The corrected drill passed. The final repeat cleared the unsold basket and closed both shifts at BDT 200 and BDT 2,400 with zero difference.

### Evidence

All 2,728 frozen files matched. The original retirement check still reports five missing empty cache directories per original profile. The comparison log matches RC.9 byte for byte. All 66 original files per profile, both sealed trees and both recovered receipt sets matched their reference hashes. Neither profile was launched, restored or changed.

Lab evidence is under `D:\ezposzcode\c10lab`. See `source-hashes.json`, `proof-hashes.json`, `windows-reconciliation.log`, `win-final.log`, `win-close.log`, `web-final.log`, `web-customer.log` and `retired-evidence-diff.log`.

The unsigned lab installer is `candidate/ezPos Pilot Setup 0.9.1-rc.10.exe`. Its SHA-256 is `49ad5bbf82267a72b2f334958bf78c72eb06619f28f4d4ab134ce62356b8e35e`.
