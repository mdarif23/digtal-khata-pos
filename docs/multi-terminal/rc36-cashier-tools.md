# RC.36 · Cashier tools and accessibility

23 December 2026 · Isolated lab · Based on RC.35 `54d916dc3bce186b9bd29eacdce88bc9cbcf67cc` on `development`

**The native Android follow-up passed. Historical evidence remains missing. Production rollout is on hold.** Hardware, field acceptance, live providers and production signing remain deferred.

## Evidence requiring attention

The initial check at 12:47 local verified all 2,728 RC.6 hashes, both sealed profiles, recovered receipt copies, metadata and sidecars. The two original temporary profile paths were absent as expected. Later the baseline and retirement evidence directories became unavailable. The owner subsequently confirmed deletion during cleanup. The surviving records identify the missing files. Searches of accessible local storage, project archives and Git did not locate matching originals. No cleanup, relocation or replacement of those directories was performed by this work. The preserved initial log and the end-of-run log are separate.

- The expected baseline is `D:/ezposzcode/rc6-freeze`. Verify the original manifest against [the independent baseline record](rc6-baseline.json) and verify every listed file. The parent Git revision omits local work.
- The expected retirement evidence is `D:/ezposzcode/phase03-verify-506c-1512/quarantine-review-961c3b0285`. Locate the original sealed A and B profiles, recovery metadata and receipt copies, then repeat read-only verification. Keep both profiles retired.
- End-of-run verification matched all 124 recorded RC.33–35 proof files and all six parent emulator images. Neither these files nor the earlier verification log can replace the missing originals.

## Installed register changes

| Plan | Available on connected registers | Remaining scope |
|---|---|---|
| #19, #20 · Quick products and shortcuts | Both apps edit up to 60 personal speed keys. Windows supports category chips, colors, reordering, F1–F8 and shortcut help subject to capabilities. F2 and F3 open the holds and quotations dialog. Android has paged search, pinning, renaming, move-first, removal and touch actions. | Android category filtering, dedicated brand filtering and Windows F9 remain open. |
| #21, #26 · Scan and expiry | Primary barcode, SKU, selling-unit aliases and configured weight labels for untracked base units. Detect conflicting labels and changed pack sizes. Validate serial quantities and duplicates. Show eligible lots by earliest expiry, require exact EZB evidence where configured and recheck at checkout. Windows suppresses rapid repeated scans. Android confirms a camera read. | Manual lot choice. No price-embedded labels or offline exact-label sale. Exact lot labels were exercised for connected cash. Other payment and saved-basket paths need qualification. The phone-to-counter stream remains restricted to primary codes on untracked, nonweighted products. |
| #28 · Customer display | A cashier with sale access can create a 10-minute pairing code for the web `/cfd` screen and explicitly send or clear a total. The pairing is scoped to business, branch and terminal. The total expires after 30 seconds and clears on disconnect or reload. Revocation requires settings edit access. Web push controls exclude native-bound displays. | No line items, receipt, payment details or customer data in this stream. No automatic mirroring. Use a single API process for these in-memory connections. |
| #29 · Requests and alerts | Record an anonymous product name and whole units, with same-view retries and merged-name handling. List and mark read recent authorized branch stock alerts. Settings viewers receive directions to Business operations in the web POS. | Drafts and retry identity are in memory. General notifications, demand administration and setup remain on web. |
| #30 · Accessibility | Modal keyboard protection, customer search focus, role-aware shortcuts, distinct spoken actions, English and Bengali controls, and status announcements. Android switches desk language without losing a draft. | Some Windows prompts remain English-only. Full assistive-technology and physical-device acceptance remain open. Changing OS font scale relaunched the Android register view. |
| #35 · Repeat sales | Eligible branch purchases and available public bundles with permission and plan checks. | Requires connectivity. Restricted financial history stays private. |
| #45 · Sales credit | Payments & returns on Windows and More payments on Android support an eligible salesperson, a two-person split totaling 100%, or single-person item overrides. Supported reviews include cash, gift and split tenders, due, verified QR/card, store credit and loyalty. | Manual attribution does not extend to quick cash, offline checkout, direct quotation conversion or reversals. Administration remains on web. Resolve pending reviewed sales before downgrade. |

Use [the display draft](../../ezPosBackend/drafts/native-displays-pilot.sql) only on the isolated pilot database after prior pilot prerequisites. The native display controls depend on this table. Retain mappings even after revocation. No production migrations were applied.

## Validation

| Check | Result |
|---|---|
| Backend | 204 files across four disposable database clusters. The initial run had 1,740 passes, three failures and three skips. All four internal pilot tests passed after building the shared package. All 39 business and device tests passed after fixing a cold-database fixture and rerunning the final integration changes. |
| Optional contracts | 26 assistant/reporting and 10 storage tests passed with local mocks. These overlap the main suite and are counted separately. |
| Shared, Android and Windows | 47 shared, 94 Android and 14 desktop tests passed. Backend build and all client typechecks passed. |
| Web POS | 712 tests across 137 files and all 35 browser scenarios passed, including six viewport widths, keyboard, accessibility, multi-process checkout, holds and collections. |
| Windows x64 | All 14 packaged scenarios passed. Verified installer and archive digests, 73 extracted files, version, configuration and 376 offline assets. |
| Android x86_64 | Emulator simulation passed using the RC.36 Hermes bundle in a copy of the RC.35 lab shell. All 1,194 archive entries compared, only the app bundle differed. Lab signature and alignment verified. The native follow-up below supersedes this simulation for installation and upgrade. |

The first browser pass exposed two F2 failures. An added-to-cart toast used a dialog role and blocked shortcuts. The guard now respects active modal focus without intercepting unrelated notifications. The packaged shortcut test also passed after rebuilding. The business access fixture now provisions its own trial and plan features without changing production entitlements.

The Windows display rehearsal inspected the event stream, verified a total-only payload, reconnected to a blank display and tested clearing and revocation. A lost request reply produced one record with three units and no stock change. Additional checks cover merged aliases, changed retry data, branch restrictions, scan collisions, weighted quantity precision and commission eligibility.

The Android emulator saved a request, preserved an unsaved name across an English-to-Bengali switch and reopened a personal tea speed key at 135% system font scale. Invoice `INV-2026-000001` recorded BDT 10 cash and zero due. Stock fell from 30 to 29 and the shift closed with BDT 10 counted and zero difference. The database confirmed one request, one sale and one payment. No real transaction took place.

## Lab artifacts and limits

The historical Android JDK and Gradle cache were unavailable during the initial run. The copied native shell retains RC.35 metadata. Its debug-signed simulation is restricted to the disposable emulator. The subsequent native APK is for the isolated emulator only.

- Unsigned Windows lab installer SHA-256 `f56e25d19a358a1a8775af08f3964534b2da1b5cb9b2ff03f9a9b61350b0949d`
- Android simulation SHA-256 `40545c2af43446a55a7e52581d2f81b733d2e3380d01ce07a5572ffdfdf6cb5e`

Local evidence is under `EZPOS_QA_EVIDENCE/36`. Consult `proof-hashes.json`, `source-hashes.json`, `protected.log`, `post-check.log` and `phone-ledger.log`. Keep lab credentials, databases and emulator images private. All six lab database servers, the test API, browser services and emulator were stopped. No listeners remained on the 18 checked ports.

## Native Android follow-up · 23 December 2026

A separate lab on the system drive restored the SDK 36 toolchain and built the native x86_64 package `com.ezpos.mobile.pilot.lab` with version code 36. The offline rebuild produced the same APK SHA-256 digest `666ee36e2580656c5b4cdc95f7d2e3c055cab4340a1f77a94f61a610ec9a2a95`. Signing certificate and permissions matched RC.35. Both an in-place upgrade retaining an open register session and an independent clean installation passed. The package requires the staging server and a matching lab TLS certificate, which expires on 29 December 2026.

The upgraded register kept a draft across a language switch and a speed key across restart. At 135% text scale it posted BDT 10 cash with a 60/40 commission split and BDT 3.75 for 0.375 units. Inventory matched the batch ledger and counted cash equaled BDT 13.75 with zero variance. Clean installation produced no additional sale or shift. All 94 Android tests and typechecking passed. Both emulators and the lab services were stopped.
