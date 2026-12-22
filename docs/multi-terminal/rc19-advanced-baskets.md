# RC.19 advanced holds and quotations

Connected software lab built on [RC.18](rc18-weighted-baskets.md) at `e57a717b`. Production rollout, hardware tests and live payments remain on hold.

## Cashier workflow

1. Sign in to the same business and branch on the two enrolled tills. Select a batch or individual serials from the stock picker. Use **Override price** on Windows or **Edit basket** on Android to enter a permitted positive unit price and a reason.
2. For a hold, use a walk-in basket. Open **Holds and quotations**, enter a name and choose **Hold basket**. From the other till, start with an empty basket and retrieve it. Check the quantity, batch or serials and any overrides before opening it. Unavailable stock or missing access leaves the hold in place.
3. For a delivery quotation, enter the charges and recipient details. On Windows, close the payment dialog after completing **Deliver this sale**. On Android use **Delivery and charges**. Open **Holds and quotations**, review packing, delivery, VAT and the total, then save the draft.
4. Accept the quotation, then use an empty basket on an open shift to convert it for exact cash. A stale fee, expired batch, unavailable serial, changed total or revoked permission can block checkout. Check the branch record and refresh the draft or selection before collecting money. If a response is lost, recover the original operation first.

Holds and drafts do not reserve inventory or take payment. Advanced holds are available only on compatible installed registers. Older web tills continue to see ordinary shared holds. Existing web quotation views use the document total and list additional charges in the terms. Branch quotation history excludes the recipient's phone and address and the override reason. The installed register uses the original instructions during conversion and rechecks them against live pricing, stock and cashier access.

## Pilot scope

Use the existing RC.18 connected basket, native pricing, advanced, conversion, register cash and receipt flags. Enable `EZPOS_WINDOWS_TRACKING` or `EZPOS_ANDROID_TRACKING` and grant inventory access for tracked selections. Enable `EZPOS_NATIVE_DELIVERY` for delivery and charges. Overrides require `pricing.price_override`. No new migration is needed.

Use one base-unit line per variant. Packs, clearance, manual VAT and baskets requiring manager approval remain outside this workflow. Delivery and named charges require a quotation. Holds remain walk-in only. Conversion accepts exact cash. Existing offline limits are unchanged.

## Validation on 22 December 2026

| Check | Observed result |
| --- | --- |
| Packaged Windows | Retrieved 0.375 units with the BDT 80 override. Saved the delivery quotation at BDT 65. The subsequent checkout collected BDT 25 cash and posted BDT 40 due with one stock deduction. Receipt history labelled the override. |
| Android emulator | Held and retrieved batch LOT-1, serial LAB-019 and an override from BDT 10 to BDT 8. A BDT 33 quotation included BDT 18 merchandise, BDT 5 packing and BDT 10 delivery. Before conversion there were no sales. Exact cash conversion created a single invoice, marked the serial sold and reduced both stock balances from 30 to 29. Five operations were acknowledged. The drawer difference was zero. |
| Cross-register API | Tested both directions between Windows and Android. An unavailable serial blocked retrieval without losing the hold. Substituting an address after review failed. A changed fee or unavailable serial blocked conversion. Restoring eligibility allowed a single sale and a retry returned the same invoice. Revoked override access prevented retrieval. |
| Regression tests | Passed 176 backend integration tests, 677 web POS unit tests, 11 browser cases, 26 shared tests, 4 allowance checks, 66 mobile tests and 14 desktop tests. The packaged Windows check was focused on weighted checkout and advanced baskets. Web print rendering now escapes the quotation text, including charge labels. Physical printing was deferred. |

### Disk space and evidence

Lossless compression of large generated files in RC.11–RC.15 reclaimed 3,316,109,312 bytes on D. Compression of RC.19 build files reclaimed 1,157,558,272 bytes on C. All 779 selected files were checked after compression. All 219 evidence records from RC.11–RC.18 matched. No source archive, installer, original profile, receipt or database was selected for cleanup.

All 2,728 RC.6 hashes matched. **The strict retired-profile check failed.** Both original Windows Temp directories are absent. RC.18 recorded five missing cache directories per original. The time and cause of the additional loss are unknown. The independent check against the retirement verifier's reference hashes confirmed both complete sealed trees (66 files and 27 directories each), both recovered receipts, their metadata hashes and the sidecar checks. The originals were not recreated. Keep the profiles retired and isolated. See `retired-strict.log` and `sealed-check.log` for the separate results.

### Lab packages

Use `C:/ezpos-c19lab/candidate` for isolated testing only. The Windows installer is unsigned. The extracted payload matched 73 Windows files and 376 offline assets. Android is a debug-signed x86_64 emulator build with lab TLS. Its v2 signature verified.

| File | SHA-256 |
| --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.19.exe` | `f850ef50b4c5febbd6bda0f5b03590ae81052f78fc296beaf509c7c61adf0748` |
| `ezPos-0.10.0-rc.19-lab-x86_64.apk` | `3caf52a3bf55d12661eeb3bc308d730cc20447cdee8f03638c9608e56dab72c0` |

The lab root contains `source-hashes.json` for the changed files and `proof-hashes.json` for the evidence. The isolated services were stopped after testing.
