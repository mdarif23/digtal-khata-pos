# RC.32 · Partial tracked pack returns and exchange charges

Isolated lab qualification on 22 December 2026, based on [RC.31](rc31-tracked-pack-exchanges.md) at `44be10ec`. Production rollout remains on hold. Physical devices, production signing and live payments remain deferred.

## Counter workflow

1. For a return, open **Payments & returns** on Windows or **Returns and voids** on Android. Find the original counter invoice and select the tracked line.
2. Choose base units for a broken pack or whole packages for an intact pack. Check the displayed restock quantity. The saved invoice determines how many pieces were sold in each pack.
3. For a partial serial return, select the serial on each returned piece. Changing quantity or unit clears the selection. For a batch return, the service restores the original consumption against the quantity still outstanding.
4. For an exchange, prepare the replacement basket first. Use **Add charges** on Windows or **Delivery and charges** on Android. Keep counter pickup selected, name each fee, enter its amount and review the total. Choose **Exchange**, find the original sale and select the goods coming back.
5. Check the goods, record a reason and enter the manager PIN. For exchanges, collect a positive cash difference or pay out a negative one. After a lost response, recover the original transaction before retrying.

## Scope and safeguards

- Partial tracked pack operations require the advanced checkout and platform tracking switches, inventory access and the relevant manager permissions. The server checks the sold factor, outstanding quantity and serial ownership. An original line with earlier returns requires explicit quantities for exchange.
- Exchange charges use the existing extra-charge capability and require a reviewed replacement total. Named fees apply after tax, discounts and coupons. The replacement invoice stores the charges in order. Delivery and noncash exchange settlement remain out of scope.
- A return after an exchange can require manual tender review. The lab reproduced a refusal when prior exchange credit had changed the original tender allocation. The automatic payout guard remains active. A partial refund followed by exchange of the remaining units passed.
- The existing web checkout and database schema are unchanged. All rehearsals used isolated PostgreSQL databases and local payment simulations.

## Evidence

| Check | Result |
| --- | --- |
| Shared contracts, checkout and boundaries | 42 passed |
| Android and Windows unit tests | 77 and 14 passed |
| Backend | 206 integration tests passed. All four opt-in pilot and handover checks passed separately. |
| Web POS | 677 unit tests and 11 browser tests passed. Production build passed. |
| Type checks | Backend, shared packages, Android, Windows and POS passed |
| Windows package | Installer and archive verified, including 73 files and 376 offline assets |
| Android package | APK v2 verified. Emulator upgrade from RC.31 to RC.32 passed. |

The backend tests on both platforms returned one serial and one batch piece for BDT 47. The remaining pieces covered BDT 47 of a BDT 40 replacement with BDT 10 in charges. The customer paid BDT 3. Duplicate, stale and missing serials, invalid fees, disabled capabilities, incorrect totals and wrong cash differences were rejected. Recovery and replay preserved the original result. Both test drawers closed with zero difference.

The packaged Windows rehearsal exchanged BDT 50 of tea for two tracked packs worth BDT 410 plus a BDT 41 fee. It collected BDT 401. A subsequent single-piece return refunded BDT 110 including the proportional fee. Serial `EX-SN-5` returned to stock and `EX-SN-2` stayed sold. The first run stopped on a SQL delimiter typo in the test. The corrected rehearsal passed.

The Android emulator sold two mug pairs for BDT 100. Returning one pair restored serials 2 and 4 and refunded BDT 50. Only serials 1 and 3 remained available for exchange. A replacement pair from `TIN-SECOND` cost BDT 60 plus BDT 5 for packing. BDT 50 of exchange credit left BDT 15 to collect. The drawer closed at BDT 65 with zero difference. All four mugs were back in stock and `TIN-FIRST` retained both units.

## Lab artifacts

| Candidate | SHA-256 |
| --- | --- |
| Unsigned Windows x64 · `ezPos Pilot Setup 0.10.0-rc.32.exe` | `c8b61ac615d7311bf2f23c7fbc6911385e92bc44a0ce781dd09e98b21ea0213c` |
| Emulator only · `ezPos-0.10.0-rc.32-lab-x86_64.apk` | `9f0813ae633b7add90cfac2ee8f632b995879d8fbfa503ab917f4fdb94810939` |

The lab holds source and proof manifests under `D:/ezposzcode/c32lab`. All 2,728 RC.6 hashes and 44 RC.31 evidence records matched. Both retired profiles, recovered receipts, metadata and sidecars passed verification. Neither retired temporary directory reappeared. Four emulator parent hashes matched after shutdown and all RC.32 lab ports closed.
