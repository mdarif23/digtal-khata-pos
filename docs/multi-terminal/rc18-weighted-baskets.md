# RC.18 weighted holds, quotations and unit prices

Isolated software lab, 22 December 2026. Based on [RC.17](rc17-weighted-checkout.md) at `18cd5b05`. Production rollout and physical equipment testing remain on hold.

## What changed

| Cashier task | Windows and Android |
| --- | --- |
| Pause a weighed sale | Hold an untracked base unit with up to three decimals. Retrieve it from either register at the same branch. A failed eligibility check leaves the hold available. The Android editor keeps the weight setting from the current catalog on retrieval. |
| Quote a weight | Review the quantity, unit price and line total. Save the draft, accept it, empty the basket and convert the quotation for exact cash on an open shift. A repeated payment request returns the original invoice. |
| Verify a completed sale | Receipt history shows the unit price saved at sale time. Packs use the entered price and unit when available. An overridden price is labelled without exposing the cashier's reason in history. |
| Complete a bundle on Android | Starting with 0.375 of a weighed base unit, adding an offer that requires one unit fills only the missing 0.625. Existing discounts and overrides remain attached to that line. Selecting the same offer again leaves a complete basket unchanged. |

Use the existing enrolled registers with `EZPOS_NATIVE_ADVANCED`, `EZPOS_NATIVE_BASKETS`, `EZPOS_NATIVE_PRICING`, `EZPOS_NATIVE_CONVERSION`, `EZPOS_NATIVE_CASH` and `EZPOS_NATIVE_RECEIPTS` enabled as appropriate on the disposable connected API. Cashier permissions and branch restrictions still apply. No migration or new feature switch is required.

## Cashier rehearsal

1. Add a weighed product in its base unit and enter 0.375. Leave the customer blank. Open **Holds and quotations**, enter a name and hold the basket. Nothing has been collected or reserved.
2. With an empty basket on the other register, retrieve the hold and confirm the exact quantity. Review a draft quotation. At BDT 99.99 per unit the expected total before discounts is BDT 37.50. The quotation and checkout must agree to the cent.
3. Check the saved document before accepting it. After opening a shift with the basket empty, convert the accepted quotation once. If the connection drops, recover the original operation before taking cash again.
4. Check the unit price and quantity under **Receipt history**. Verify stock, the invoice and counted cash against the register.

## Pilot boundaries

The cashier enters the weight manually. Native holds and quotations still exclude packs, tracked stock, manual price overrides, delivery and charges. A draft is refused if the quotation's VAT or total differs from checkout. Counter delivery and override payment follow the [RC.17 rules](rc17-weighted-checkout.md). Existing offline allowance limits remain unchanged. Web checkout and the web hold endpoint retain their existing behavior.

## Validation

- The packaged Windows rehearsal held and retrieved 0.375 units, saved a draft, then applied an override to the active basket. A single BDT 65 delivery included BDT 25 cash and BDT 40 due. Receipt history labelled the BDT 80 override and stock went from 10 to 9.625.
- A writable Android emulator image based on the signed-out RC.17 lab installation upgraded to RC.18. Android System UI briefly stopped responding at startup and recovered after choosing **Wait**. The app retrieved 0.375 units, saved and accepted a BDT 37.50 quotation and converted it to one cash invoice. History showed the saved BDT 100 unit price. Stock decreased from 30 to 29.625. All five operations were acknowledged, no holds remained, no hardware commands were issued and the counted drawer matched BDT 37.50.
- The backend integration test ran in both directions between Windows and Android. At BDT 99.99 per unit it verified BDT 37.50 without a discount and BDT 32.50 after a BDT 5 discount. Failed retrieval with the feature disabled left the hold intact. Retrying conversion returned the same receipt. Stock moved from 8 to 7.25 over the two conversions.
- All 175 backend integration tests, 25 shared tests, 4 allowance checks, 66 Android tests, 14 desktop tests, 11 web browser scenarios and the focused packaged Windows rehearsal passed. Backend build, POS build and type checks passed. The first web unit run had seven failures across three files during concurrent builds, including timeouts. A complete rerun passed all 677 with the original timeouts and no source changes.
- All 2,728 frozen RC.6 file hashes matched. Both retired profiles retained all 66 files each, sealed copies, recovered receipts, metadata and sidecars. The strict verifier still reports five absent cache directories per profile, unchanged from RC.17. The four RC.17 emulator backing files matched their pre-run hashes.

## Lab packages

The files are in `D:/ezposzcode/c18lab/candidate`. The Windows installer is unsigned and its 73 unpacked files and 375 offline assets were checked. The Android emulator APK is debug-signed with a verified v2 signature and uses the temporary lab TLS configuration.

| File | SHA-256 |
| --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.18.exe` | `66e8b36d68abafe64d9e249033ec5b35b5b8a7ca37600eee6e6c31d043e0347f` |
| `ezPos-0.10.0-rc.18-lab-x86_64.apk` | `3f559b259c6c4b727c91394252d2dd40f8d96e3e318bd76f5affc855480663b1` |

See `C:/ezpos-c18lab/source-hashes.json` and `C:/ezpos-c18lab/proof-hashes.json` for input and verification records. The installed features remain limited to the connected pilot.
