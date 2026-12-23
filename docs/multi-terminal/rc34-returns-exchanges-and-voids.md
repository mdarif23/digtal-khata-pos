# RC.34 · Returns, exchanges and voids

23 December 2026 · Based on RC.33 `f902d190b8ee396f581661aafcfecfa2c5893bbe` on `development`

**Isolated software qualification passed. Production rollout remains on hold.** Physical devices, scanners, printers, payment terminals, live providers and production signing remain deferred. No production database, schema migration or new web checkout path was needed.

## Cashier and manager workflow

| Plan item | Connected Windows and Android behavior |
|---|---|
| #73 · Loose serials | Choose a sold piece on the matching invoice line at the current branch. Each returned serial leaves the picker. Existing tracked pack checks continue to apply. |
| #76 · Disposition | Choose a reason and restock, inspection or damage. Inspection and damage stay out of sellable stock. A damaged reason cannot be paired with immediate restock. |
| #77 · Refund destination | Offer eligible original tenders, cash, a verified original payment or store credit. Credit requires an eligible linked customer, cash funding and owner access with customer payments enabled. |
| #78 · Exchange difference | The server calculates the return and replacement totals before approval. It checks them again on submission. A positive difference requires collection. A surplus can go to eligible cash or the original verified capture. |
| #79 · Delivery | Show fulfillment state and delivery fee. Use Orders & Delivery to review courier, stock and fee handling. Installed apps cannot automatically reverse delivery orders or create a replacement delivery. |
| #80 · Payment review | Route unsupported tenders, missing allocations and ambiguous prior exchange balances to review. Never pay an unallocated amount. A failed provider payout remains under review on recovery. |
| #81 · Void approval | Require an eligible sale and current approval. Recheck branch, authority, payment and prior return state under lock. Repeated requests cannot void the sale twice. |

**External collections require independent confirmation.** Where enabled, a manager may record an already received card or Bangla QR difference after checking the external payment. The reference alone cannot establish payment. The entry is recorded separately from drawer cash and does not establish a provider capture. The lab used simulated payments only.

**Before downgrading**, recover and reconcile every pending RC.34 trade on RC.34. The RC.33 reader cannot reconcile the store-credit leg of a pending RC.34 refund. Keep an unresolved transaction under review and check the original key before any further payout. Recovery checks amounts and destinations without persisting the approval PIN, reason or external reference in the local pending journal.

## Reconciliation evidence

- Both installed session paths exercised a BDT 40 return against a BDT 45 replacement. Two separately recorded BDT 5 external collections added zero drawer cash. A duplicate card reference was rejected without another refund or stock movement. Four BDT 40 cash collections less one BDT 20 cash refund closed at BDT 140 with zero difference.
- A damaged return produced one BDT 20 customer credit and no cash payment. Three successive loose serial returns covered inspection, damage and restock, with a warranty cancellation for each piece. A deliberately incomplete prior allocation blocked another payout and void.
- A BDT 40 return against a BDT 10 replacement sent the BDT 30 surplus to the original payment. The mock provider covered success and refusal. Replaying each request and querying its status made no second payout. Tests also covered changed differences, expired approvals, duplicate voids, allocation review and exchange charges.
- The Android emulator opened a shift, settled a BDT 20 quotation in cash, returned BDT 10 for a quality issue and routed the returned tea to inspection. Tea and sugar each remained at 29 sellable units. The drawer closed at BDT 10 with zero difference.

## Regression results

| Area | Result |
|---|---|
| Backend | 205 test files across the main run and installed sessions. The main run passed 1,743 tests. All 25 installed-session tests passed. Opt-in reruns passed 26 assistant/reporting and 10 storage tests, including the previously skipped cases. These reruns overlap the main run. |
| Shared and installed | 45 shared core, 14 desktop and 82 mobile tests passed. Backend, POS, desktop and mobile TypeScript checks passed. |
| Web POS | 688 tests across 133 files passed. All 35 Chromium scenarios passed across runs, including two API processes, queue recovery, accessibility and keyboard navigation. |
| Packaged Windows | All 11 scenarios passed across runs using the extracted candidate. Ten passed together. The expense recovery scenario passed with both expense viewing and entry enabled. |
| Android | The x86_64 emulator accepted the upgrade and the corrected lab APK. The checkout, partial refund, stock and drawer checks above passed. The remaining Android coverage comes from automated tests, including SQLite recovery. |

The reporting test now gives synthetic historical invoices a separate number range. The keyboard test waits for the first basket quantity and actual focus before Enter, then allows a transient focus guard to finish before asserting containment. The expense test declares both required expense flags. A supplier panel test timed out on a busy first run, passed alone at the default timeout and passed in the full suite with a 20-second test timeout. The storage tests used a loopback S3 simulator.

## Lab packages and evidence

| Candidate | SHA-256 |
|---|---|
| Unsigned Windows NSIS `ezPos Pilot Setup 0.10.0-rc.34.exe` | `947b3cb40406d011d417c1cfd27260286d057bdd57b9fe2f03162bcdd12f402a` |
| Debug-signed emulator `ezPos-0.10.0-rc.34-lab-x86_64.apk` | `e0a0de743bb16cf73c3d1937d19bb48710125e4d390fbde36fbdc98f8742d6eb` |

The Windows archive matched all 73 extracted application files. The package verifier checked the configuration, version and 376 offline assets. The Android v2 signature verified. The initial Android build omitted the public HTTPS origin and correctly refused to connect. For this rehearsal only, the staged Android client used the lab TLS origin `https://10.0.2.2:15535` directly. A clean, separate Expo `export:embed` run with `NODE_ENV=production`, a cleared Metro cache and the unmodified repository client verified the injected origin in the release JavaScript bundle. This did not requalify the full Gradle packaging path. Verify the target origin in the final signed APK before distribution.

The ignored local folder `EZPOS_QA_EVIDENCE/34` contains the candidates, selected logs, changed-file fingerprints and proof manifest. Both disposable PostgreSQL servers and all test listeners were stopped. All 2,728 RC.6 files, both sealed profiles, recovered receipts, metadata and sidecar checks, 44 RC.33 proof files and four parent emulator hashes verified. Keep the original evidence in place.

RC.35 covers tender and pricing controls. Hardware acceptance, provider acceptance and deployment remain separate decisions.
