# RC.37 · Recovery and shift reconciliation

Isolated software qualification, 23 December 2026. Parent revision `274a32a32c7342b8ba316cc47c511b4a73588124` on `development`. The test shop, terminals, customer data and payments are disposable. Production rollout, signing for distribution and physical hardware acceptance remain on hold.

## What cashiers can recover

- Both installed registers show pending work and the age of the last successful stock read. Stock more than five minutes old calls for a refresh. Unknown time and backward clock changes do not establish freshness. A stock timestamp cannot authorize a sale or increase an offline allowance.
- An unpaid draft and a frozen payment have different lifetimes. Windows checkpoints the cart locally and flags a failed save. After restart, review a restored cart before charging. Android offers a same-register, same-shift draft for ordinary walk-in lines in base units. Use Hold for an adjusted, tracked or customer-specific basket. Draft recovery never posts a payment.
- Use the original operation screen and identity to resolve a pending key. If the receipt is missing or the returned details disagree, keep the operation for review. Never enter a replacement sale to clear an uncertain payment.
- Counts can be entered as an amount or by configured denomination. In a blind close, the cashier enters the count without seeing the expected balance. Differences are reconciled against server cash. A manager reopening the shift creates a new count window. Refresh the register and recount before closing. The original committed close can still be looked up by its original key.
- This change keeps existing offline limits and register journal formats. Android installs local draft storage alongside existing tables. No production migration was applied.

## Qualification record

| Area | Observed result |
| --- | --- |
| Backend | 204 files across four isolated PostgreSQL clusters. 1,743 passes, zero failures and three opt-in skips. Separate assistant and storage runs passed 26 and 10 tests respectively, including the skipped cases. These runs overlap. After the reopened-shift change, all 39 affected integration tests passed. |
| Reconciliation | Tested both native close paths, missing and stale count windows after a manager reopen, replay, denomination mismatches and a simultaneous web and native close. A single closing request wins the race. |
| Shared and installed tests | 52 shared, 15 desktop and 101 Android tests passed. Coverage includes abrupt exit, SQLite full, failed draft retirement, WAL recovery, lost payment replies, allowance expiry and persisted HTTP 429 throttling. Backend build and all three client typechecks passed in the lab. |
| Web POS | First unit run passed 715 of 717. Expense details and loss prevention timed out while loading under concurrent builds. The first focused rerun still missed the loss prevention button. The final single-worker rerun passed all 10 tests in four affected files without source changes. All 35 browser tests passed against the built POS, including accessibility, two cashiers competing for the last unit, checkout recovery and queue leases. The initial Playwright server startup exceeded 180 seconds. The rerun served the finished build with Vite preview. |
| Packaged Windows | The first standalone recovery run timed out waiting ten seconds for Electron to exit. It passed unchanged on repeat and in the suite. The full suite passed 14 of 15. The offline pricing test hit the same exit timeout and passed unchanged when run separately, preserving the reserved price through outage, restart and a lost upload reply. |
| Reader compatibility | Both directions between RC.36 and RC.37 passed on disposable SQLite copies for the Windows journal and the Android register history format. Each reader rejected the wrong variance and resolved the original pending key with matching evidence. The source copies kept their hashes. This tests journal readers only. |

## End-to-end checks

**Windows.** Opened with 100 by denomination, interrupted a cart and resumed the protected session. The draft returned without a pending payment. Clearing it re-enabled stock refresh. A blind count of 90 concealed the expected cash. The server committed the close before the test dropped its response. Recovery found the original close, a difference of −10, both count sheets and the closing note. The unpaid cart created no sale.

**Android.** Used a private Android 16 x86_64 emulator clone. During boot the emulator displayed system and UI responsiveness warnings. Waiting allowed it to finish. Opened a zero-cash shift on RC.36 and installed RC.37 in place. The same sign-in, register and shift survived. Refreshed stock, selected one tea, force-stopped the app and restored the unpaid draft. At that point the shop had 30 units and no sales or payments. Reviewed a fresh quote and paid BDT 10 cash. After another forced restart the basket was empty. Entered nine BDT 1 notes. Blind review concealed the expected total and the closed screen showed −1. After restarting again, SQL verified a single paid invoice, one payment, one movement, 29 on hand, zero reserved, one closed shift and one closing reconciliation with expected 10, counted 9 and difference −1.

## Artifacts and limits

- Windows lab installer `ezPos Pilot Setup 0.10.0-rc.37.exe` is unsigned. SHA-256 `7f77704600a2218514f276e596d1ec66747c8934e3b59afaf3ffbd0a63452818`. Extraction reported trailing archive data. The installer verifier matched all 73 files, configuration, version and 376 offline assets.
- Android lab APK `ezPos-0.10.0-rc.37-lab-x86_64.apk` targets the emulator and isolated TLS endpoint. SHA-256 `c3994db3f001376ad3bbed79afecce13884270cb3c62d863a5bca11d5c933f74`. Checked version code 37, RC.36 lab signer and permission parity, signature, alignment, certificate and bundled JavaScript.
- The local evidence folders are `EZPOS_QA_EVIDENCE/37` and `D:/ezpos-c37lab`. The SHA-256 of the main proof-hashes.json manifest is 58057f4a4b99c12a1a366f702cc2d87adc10a2e763f2d3249e7990990ca9417c. All 35 changed code and test files matched the lab copies. Six lab PostgreSQL clusters, emulator and test services stopped. The checked ports had no remaining listeners.
- Reverified all 210 entries in the remaining RC.33–RC.36 manifests and six parent emulator image hashes. The previously deleted RC.6 freeze and retired Windows profile evidence remain unavailable. The newer evidence cannot establish the contents of those missing originals.
- No hardware acceptance, physical Android package qualification, production deployment or change to the rollout hold. The run qualifies the scenarios above in software only.
