# RC.17 weighted checkout and delivery payments

Isolated software pilot, 22 December 2026. Based on RC.16 at `219443cc` on `development`. No migration or production change. Physical scales, scanners, printers, real payment providers and deployment remain deferred.

## Register setup

Use a disposable connected API with an enrolled Windows or Android till, a permitted cashier, an open shift and the existing native pilot prerequisites. Keep shop replication off for these operations. The new `EZPOS_NATIVE_ADVANCED` switch defaults to off. Set it to `true` in the lab, enable `EZPOS_NATIVE_PRICING` for the basket editor and `EZPOS_NATIVE_DELIVERY` for an active delivery zone. Enable only the tenders under test with `EZPOS_NATIVE_DUE`, `EZPOS_NATIVE_CUSTOMER_PAYMENTS`, `EZPOS_NATIVE_CARD` and `EZPOS_NATIVE_QR`. Enable `EZPOS_NATIVE_SPLIT` to combine a tender with cash. Customer lookup and account permissions still apply.

1. Mark the test variant as sold by weight. Add its untracked base unit and choose **Edit basket**. Enter the quantity in the displayed unit, for example 0.375 kg for 375 g on a kilogram product. The cashier enters weight manually. Use positive quantities with up to three decimals. Packs, tracked stock and ordinary items require whole quantities.
2. On Windows choose **Override price** on the line. On Android use **Override unit price** inside the editor. Enter a positive unit price with up to two decimals and a reason. The server checks `pricing.price_override` and saves the reason with the sale. This feature grants no clearance or below-minimum exception.
3. Select a customer for due, loyalty or store credit. In Windows payment choose **Deliver this sale**, supply the recipient, address and zone, then **More delivery payments**. On Android use **Delivery and charges**, apply the charges, review the quote and choose **More payments**. Verify the packing charge and delivery fee separately. Cash checkout remains available.
4. Refresh a stale quote before starting a payment. If the response is lost, recover the original operation on the same register before collecting again. A pending provider payment needs verified completion. Review the invoice and reconcile the drawer.

The additional delivery tenders use untracked items. Use connected checkout for fractional quantities, overrides and deliveries. Keep these out of offline allowances, holds, quotation conversion and exchanges. Counter delivery does not dispatch a courier. Native delivery reversals remain outside this pilot. The [RC.15 offline rules](rc15-offline-pricing.md) still apply.

## Rehearsal results

| Check | Observed result |
| --- | --- |
| Packaged Windows and Android emulator | Each recorded one sale of 0.375 units at BDT 80 per unit, plus BDT 5 packing and BDT 30 delivery. Total BDT 65, cash BDT 25, due BDT 40. Both saved the reason. Stock moved from 10 to 9.625 on Windows and 30 to 29.625 on Android. Android counted BDT 25 with zero difference. Neither generated a hardware command. |
| Delivery payments on both server paths | Store credit and loyalty each settled a BDT 20 delivery. Recovery left both balances at zero with one stock deduction per sale. Simulated card and Bangla QR each collected BDT 40 alongside BDT 5 cash. A rate change during provider confirmation preserved the reviewed fee and repeated recovery returned the original sale. |
| Validation | Rejected ordinary fractional items, excess precision, a blank reason, stale totals and fees, and a disabled feature. Android rejected an unauthorized override and a payment after permission was revoked. The emulator revealed a bundle hint rounded to 0.63. A server regression test now verifies the exact 0.625 remaining. |
| Regression checks | 175 backend integration tests, 677 web POS tests, 11 browser scenarios, 25 shared tests, 4 allowance checks, 65 mobile tests, 14 desktop tests and 8 packaged Windows scenarios passed. Backend build, TypeScript checks and POS build passed. |
| Preservation | All 2,728 RC.6 file hashes matched. The strict retired-profile check still flags five missing cache directories per profile. Comparison against RC.16 confirmed no change to that discrepancy. All 66 files per profile, sealed copies, recovered receipts, metadata and sidecars matched. |

## Lab artifacts

The candidate directory is `C:/ezpos-c17lab/candidate`. The Windows installer is unsigned. The extracted application matched all 73 packaged files and 375 offline assets. The Android x86_64 APK uses the lab TLS configuration and debug signing key. Its v2 signature verified.

| File | SHA-256 |
| --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.17.exe` | `fda3deba211efda2cd0d0cfb427c02ded1f1887d2617aceb1ad67eb77f3f8165` |
| `ezPos-0.10.0-rc.17-lab-x86_64.apk` | `f24cb7e9179a93281d0b1d2fd8326a00fcb7507718c189c92f1e1adffee913a0` |

The lab root holds `source-hashes.json` for changed sources and `proof-hashes.json` for the logs and candidate binaries. Keep both artifacts in the isolated lab.
