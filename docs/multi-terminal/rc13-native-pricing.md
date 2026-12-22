# RC.13 · Discounts, offers and basket editing

22 December 2026 · Isolated software lab · Hardware deferred · Production rollout on hold

RC.13 builds on [RC.12](rc12-customer-payments.md) at `c88beced`. No new migration is required. The existing web back office remains responsible for creating offers, configuring coupons and managing approval rules.

## Cashier guide

1. Open a connected shift. On Windows, choose **Add bundle** on an offer card. On Android, open **Bundle offers** and choose **Add missing items**. Starting with a partial basket adds only the missing base units. A pack already in the basket counts toward its contents.
2. Choose **Edit basket** to change whole quantities, remove lines or undo a removal. Apply the edits together or cancel to leave the basket unchanged. Use the stock picker for tracked quantities.
3. With discount access, enter a percentage or fixed amount on a line or the whole basket. On Android, tap **%** to switch to a fixed discount. A coupon can accompany a line discount. Use either a coupon or a basket discount. Clear a discount by deleting its amount.
4. Check the server price. On Android, tap **Get server quote**. Review eligible promotions, missing components, coupon savings and the total before taking money. A bundle price can change when quantities change, the offer expires or a coupon suppresses a promotion.
5. If the server requires approval, follow the shop's existing review procedure. Android directs sales requiring margin review to a staffed counter. If payment is interrupted, check the original operation before taking more money.

## Scope and controls

- `EZPOS_NATIVE_PRICING=true` enables the installed pricing tools in a connected lab with native enrollment and the relevant Windows or Android checkout settings. It defaults off and is unavailable on a sync server. Manual discounts require `pos.apply_discount`. The server rechecks the charge against the reviewed total.
- The bundle picker lists public offers for the assigned branch with available whole, untracked components. Reserved stock is excluded. Offer eligibility and stacking are decided by the pricing engine at checkout. A basket edit does not reserve server stock.
- The editor supports English and Bengali input on Android. Adjusted baskets support connected cash and eligible due, loyalty and store credit payments, including a cash portion. Each payment option still needs its own feature and permissions. Clear manual discounts and coupon codes before gateway payments, exchanges, holds, quotations, handoff or offline checkout. Existing offline allowances are unchanged.
- Installed receipts include coupon savings in the discount total. The ledger retains separate sale discounts and coupon redemptions. Web receipt behavior is unchanged.
- A new Windows profile starts with automatic drawer opening off. Existing preferences and browser defaults are preserved. Web and Windows line discounts target the selected selling unit. Older calls without a unit apply only when the SKU identifies one line.

## Lab results

| Rehearsal | Result |
| --- | --- |
| Packaged Windows | Started with one tea and completed a bundle for BDT 140. Edited a second sale to two teas, 10% off the line and BDT 5 off the basket, for BDT 175. A third sale used a BDT 7 coupon for BDT 93. The shift closed at BDT 408 with zero difference. |
| Android emulator | Completed a partial bundle for BDT 17, edited two teas with a 10% line discount and BDT 1 basket discount for BDT 17, then used a BDT 2 coupon for BDT 8. The shift closed at BDT 42 with zero difference. |
| Reconciliation | Each pricing rehearsal recorded one coupon use, one bundle use, four teas and one bun sold, and zero hardware commands. |
| Safety | Tests covered invalid values, blocked stacking, unit isolation, stock rollback, disabled pricing, reserved stock, stale prices and replay after a committed payment. An initial below-cost Windows fixture triggered margin protection. The fixture price was corrected and the policy stayed in force. |
| Regression | 141 backend integration tests, 23 shared checks, 63 Android tests, 13 desktop tests, 677 web POS tests and 11 browser scenarios passed. TypeScript and feature boundaries passed. Workspace, Windows and Android dependency audits reported zero findings. |

To repeat the Windows pricing test, set `EZPOS_PILOT_EXE` to the extracted lab executable, configure the disposable Playwright database and enable native enrollment, Windows pilot, native cash and native pricing. Run `npm run test:e2e -w pos -- pricing-pilot --workers=1 --trace=off`. The test creates a fresh profile and checks receipts, stock, coupon use, promotion use and drawer totals.

All five packaged Windows scenarios passed against the extracted final installer. They covered adjusted pricing, customer payments, due collection, split sale recovery, partial return and register replacement. The 20-checkout drill recorded a 672 ms 95th percentile. These timings describe this lab run only.

## Local evidence

The isolated lab is at `D:\ezposzcode\c13lab`. The Windows build is unsigned. The Android x86_64 APK uses a test key and emulator-only HTTPS endpoint. Neither artifact is approved for distribution.

| Candidate | SHA-256 |
| --- | --- |
| `candidate/ezPos Pilot Setup 0.10.0-rc.13.exe` | `37bbf2dfb07fec31b62f4dd9f5c57085a8196ae77970a4df8fec4ec11c0c6951` |
| `candidate/ezPos-0.10.0-rc.13-lab-x86_64.apk` | `0d68b2982b6ed299a30d7929baa902fd8dd04a0aa9939de6e8a5985fdf481227` |

The installer payload matched all 73 staged files and included 375 offline assets. The APK passed v2 signature verification. The 36 changed source and test files matched the lab checkout. See `source-hashes.json`, `proof-hashes.json`, `verified.log`, `signer.log`, `android-walkthrough.log`, `reconciliation.log`, `windows-reconciliation.log`, `web.log` and `win-final.log`.

All 2,728 RC.6 hashes matched. The strict retirement verifier still flags five missing empty cache directories per original profile. The read-only comparison matched RC.12, including both sealed trees, all 66 original files per profile, recovered receipts, metadata and sidecars. Neither profile was opened by the POS or modified.
