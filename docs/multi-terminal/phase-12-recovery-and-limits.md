# Phase 12 — Recovery and operating limits

16 December 2026 · Internal qualification · Operations and QA

**Phase 12 lab validation is complete. Physical verification is deferred.** The owner approved [Phase 13 software development in the isolated lab](phase-13-pilot.md) on 16 December 2026. The [approved offline pilot limits](checkout-ownership.md) remain unchanged. These results cover one Windows lab host and synthetic data. They do not authorize merchant rollout.

## Lab validation summary

| Area | Evidence and decision |
|---|---|
| Service recovery | Both services met the approved recovery targets in the completed lab recoveries. The [encrypted archive](#encrypted-archive-recovery-on-a-separate-drive) rerun passed nine cases. Through the first new acknowledged sale, shop recovery took 59.094 s and cloud recovery took 60.716 s. |
| Interrupted sale | When the standby already held the commit, replay recovered the original invoice. With a gap, checkout stayed closed. [Recovering the missing log](#recovery-when-the-stopped-primarys-storage-survives) permitted a verified reopening. The unresolved case is a safety check and has no successful recovery time. |
| Queues, stock and payments | All 50 offline and synchronization integration cases passed, including HTTP replay of 1,000 customer events. Prior [load runs](#lab-evidence) covered 201, 1,000 and 10,000 events, catalog performance and paired checkout contention. Event volume does not raise the offline sales limit. |
| Register recovery | The [Windows pilot](#device-recovery), [standalone Android emulator](#standalone-android-checkout-under-full-disconnection) and [replacement installation](#replacement-android-installation-and-printer-reconnection) covered lost responses, restart, disconnected cash and access revocation. The final run passed 15 installed-session, 44 Android and seven desktop journal tests. |
| Counter and web POS | Simulated scanner tests covered failed lookup and correct product selection. The bridge passed five simulated faults and 31 unit tests. The web POS passed 672 unit tests and ten browser tests across checkout and queue recovery. |
| Test isolation | All 20 local-server tests, backend and bridge script type checks and package boundary checks passed. The checkout drill rejected a mistyped mode and refused both disconnected modes without the dedicated standby setup. |

The detailed sections below include earlier runs as well as the final checks. Case counts overlap across scenarios. The [deferred field checklist](#remaining-field-validation) records what remains before field sign-off.

### Verify the saved lab results

On 16 December 2026 the [evidence verifier](../../scripts/verify-phase12.mjs) checked 21 saved logs from the runs described here. The [evidence file](phase-12-lab-evidence.json) contains their filenames, SHA-256 digests and selected results. It excludes raw logs, customer records, credentials and machine paths. All 21 originals matched. A separate copy with an extra blank line retained the same measured outcome and failed the digest comparison as expected. All eight [verifier tests](../../scripts/verify-phase12.test.mjs) passed.

Run from the project root using the lab's Node 26 environment. Supply the directory holding the named logs as `$lab`. If `cold.log` and `coldboot.log` are stored separately, supply their directory as `$android`. Omit that argument when all files are together.

```powershell
node --test scripts/verify-phase12.test.mjs
node scripts/verify-phase12.mjs --check "$lab" "$android"
```

For a fresh run, omit `--check` to validate the same scenarios and print a new summary without changing the saved evidence. Use the listed filenames, one run per file, with the original UTF-8 text reporters. Log format changes can require a parser update. A missing capture or failed check returns a nonzero exit code.

The verifier checks recovery order, matching commit positions, the hold when evidence is missing, reopening times and selected regression results. The hashes detect changes relative to this snapshot. They cannot authenticate the original run or establish field readiness. The check reads existing files only and does not repeat the underlying drills.

## Find a checkout without collecting twice

1. Open **Settings → Hardware → Receipt and payment recovery** in the affected branch. Check the server, counter, sample time and queue. A dash means no evidence is available. A shop sample says nothing about a disconnected device’s private queue.
2. Enter the exact printed slip, invoice, sale operation key, sale event UUID or checkout payment reference. Check the returned counter against the original. A missing match, stale report, unavailable service or ambiguous key is inconclusive. Check the original device and destination before taking further action.
3. Follow the applicable row. **Record escalation** saves a handoff in the audit log. Contact the assigned responder separately. **Record verified outcome** is available only for a final result. Neither action retries a sale, moves funds, opens a drawer, closes a stock discrepancy or changes an allowance.

| Evidence | What to do |
|---|---|
| Recorded with review | Preserve the sale. Review stock, fee or receipt evidence in the existing manager workflow. Never recreate the sale. |
| Not applied | Check the rejection, original paper slip, cash and any separate payment. Resolve the conflict in its original workflow. |
| Open allowance or missing device acknowledgement | Keep the reservation. Compare the original device’s queue and server receipt. Even an expired allowance may have been spent. |
| Payment uncertain | Stop collection. The payments lead checks provider status, amount and reference using the existing verified payment workflow. |
| Rejected or cancelled payment | Verify the exact attempt and check for another successful tender before deciding how to proceed. |
| Confirmed, cancelled sale or refunded | Compare the corresponding receipt or provider record and record the verified outcome. |
| Cloud acknowledgement pending | Retain the local receipt. Use original-key recovery and inspect its delivery status again. |

Access requires the current business and branch, terminal management, sales reporting and sales view. Lookup and recording require full access and live manager validation on a shop server. Inspecting a reference uses POST to keep it out of URLs. The server returns limited evidence and binds decisions to a signed revision. It rechecks the evidence and deduplicates the same manager request. Audit entries retain actor, branch, action, request UUID, state, a keyed reference digest and a UUID operation reference when available. Do not put raw payloads, customer details, card details or credentials in a support ticket.

## Alerts and ownership

The panel polls every minute while expanded. Cloud views show the latest sample for the active shop generation. The dashboard detects duplicate identifiers and repeated captures against a payment row. A clean count cannot rule out equivalent purchases made under independent keys. Update reports are manual because pilot installers are manual. These are in-app warnings. No external paging service was connected.

| Signal | First responder | Action and escalation |
|---|---|---|
| Suspected duplicate or uncertain tender | Shift manager and payments lead | Immediately hold that tender and compare receipts and ledger entries. Escalate any mismatch to finance and engineering before continuing. |
| Queue grew between samples, oldest acknowledgement at least 5 minutes old, failed uploads or missing shop sample for 2 minutes | Shop manager | Preserve the queue. Check connectivity, storage and pairing. Contact sync operations if still growing at the next sample or immediately for a disputed receipt. |
| Missing stock pull or last pull at least 15 minutes old | Stock lead | Verify reservations and last successful pull. Hold affected stock if authority is unclear. Escalate persistent errors to sync operations. |
| Failed update | Device administrator | Record the affected counter, pause updates and preserve its database. Report restoration only after verifying schema, pending keys and access. |
| Register difference in the last 24 hours | Shift manager | Recount, compare movements and involve finance before signoff. Retain the discrepancy in history. |

These thresholds are pilot alerts, independent of existing sale blocking rules. Record UTC time, branch, terminal and case/operation UUID when escalating. A manager reviews open items before handover.

## Recovery procedure

- Isolate the original and copy. Pause jobs and traffic. Preserve both histories. Verify the expected installation, backup identity, integrity, application version and recovery point before comparing data.
- Restore PostgreSQL into a new isolated target. Require read-only defaults and revoked station, bridge and refresh credentials. Keep network isolation in place even for privileged operators. Compare invoice keys, payments, refunds, inventory, batches, serials, register balances, queue and receipt evidence. Review each variance and missing marker separately. Matching the backup alone does not authorize cutover.
- For SQLite, use a consistent online backup or a verified quiescent capture including required WAL state. Keep keys and sessions separate. Check integrity, identity and pending records on the isolated copy. Compare each original key, cash, amount and receipt with the authoritative record. Recover an accepted receipt only when the evidence matches. Keep unmatched operations on hold. Never regenerate sale keys, clear the database or copy credentials onto a replacement.
- Fence the old generation or revoke the lost station and verify that its credentials fail. Resolve outstanding shifts, allowances and conflicts before activating a replacement. If the device is missing, a reservation cannot establish whether the cashier took payment. Preserve the hold and compare cash, slips, stock and provider evidence with finance. Missing local-only data may be unrecoverable.
- On failed verification keep both histories isolated and stop cutover. For a UI rollback revert the recovery panel and routes together, retaining the audit history. No new migration or change to checkout payloads is required.

## Lab evidence

The isolated run used Windows, Node 26.13 and PostgreSQL 18. All data was synthetic. No production credentials, deployments or enrollment changes were needed.

| Queued customer operations | Outbox row bytes | Drain | Forced redelivery | Cash checkouts | Checkout p95 | Node peak RSS, KiB |
|---:|---:|---:|---:|---:|---:|---:|
| 201 | 160,800 | 862 ms | 76 ms | 34 | 44 ms | 387,112 |
| 1,000 | 800,000 | 3,768 ms | 82 ms | 100 | 30 ms | 387,812 |
| 10,000 | 7,999,992 | 31,054 ms | 60 ms | 100 | 39 ms | 595,700 |

The [queue drill](../../apps/api/src/test/lanSync.integration.test.ts) exercises a real HTTP receiver and the outbox worker sharing one test database. It drops the first reply, forces lease expiry, rejects stale settlement, injects missing, corrupted and repeated results, splits a batch and compares every reverse-order replay with the recorded receipts. Each run passed 14 tests. The initial 10,000 replay encountered HTTP 429. The rerun honored the server’s 27-second retry interval. The table excludes the separate full replay and throttle wait. Forced redelivery covers the first 100 events after forced expiry, excluding the normal lease timeout. Storage is the sum of PostgreSQL row sizes, excluding indexes and WAL. Peak memory covers the test process including its receiver. Cash checkout runs alongside drain for at most 100 sales. This does not qualify 10,000 offline sales.

The [catalog run](../../apps/web-pos/e2e/core-pos-load.spec.ts) covered 10,000 products, 12,500 variants, 6,000 sales, 2,000 purchases and eight cashiers. Mixed checkout p95 was 188 ms. Catalog page p95 was 49 ms. Browser first match took 58 ms and cold readiness 1,026 ms. These figures exclude physical scanner latency. In the separate [paired-server run](../../apps/api/src/test/crossMode.integration.test.ts), 12 competing LAN sales had 96 ms p95 and the backlog confirmed in 1,133 ms after recovery. All 31 cases passed, including revocation, original receipt lookup on both servers and restored re-push without duplicate effects.

| Rehearsal | Result |
|---|---|
| Cloud PostgreSQL | Dump 2,383 ms. Restore and verification 11,208 ms. Compared 12,389 sales, 11,565 payments, 343 refunds, 185 serials and 560 register sessions, including optional receipt and grant tables. |
| Shop PostgreSQL | Dump 487 ms. Restore and verification 3,459 ms. Compared 26 sales, 26 payments, 8 batches, 3 serials, 8 sessions and 28 outbox rows. The fixture’s deliberate cash variance and single missing sale marker were both flagged. |
| Android SQLite | A 28,672-byte live WAL backup retained one pending cash sale and its consumed allowance. The integration rerun took 8 ms for backup and validation. An accepted original key recovered the same invoice without another stock debit. Revoking a missing phone kept outstanding grants reserved and blocked replacement. |
| Windows SQLite | A 45,056-byte journal copy took 12 ms to back up and verify. It preserved a prior drawer claim and reconciled one pending key against a fixture reply exactly once. |

Both PostgreSQL targets matched the source hashes of selected fields and had zero pending deliveries in the measured queues. The PostgreSQL test also verified that writes were refused. Non-empty pending recovery was exercised separately through the queue, paired-server and SQLite tests. Both SQLite drills used Node on Windows. The measurements exclude device provisioning, physical storage failure, network recovery and operator work.

Web checks passed across 670 unit tests, 43 browser cases and one separate two-API case. The eight checkout cases passed again with the [manager verification step](../../apps/web-pos/e2e/pos-checkout.spec.ts) and 67 hardware tests passed after the branch-ID correction. The installed-session integration suite passed 15 tests, Android passed 44 and desktop passed seven. The backend build, POS type check and package boundary check passed.

### Reproduce in an isolated lab

Use a dedicated disposable local PostgreSQL cluster with the project’s test environment, migrations and optional pilot schemas. Use synthetic data and disable production jobs and backup reporting. The paired suite recreates its three stage databases. Never point it at a shared cluster.

1. Run the backend integration files with `INTEGRATION_TESTS=1`, a disposable `ezpos_test` database and `node --import tsx --test --test-force-exit` from the backend directory. Run `src/test/lanSync.integration.test.ts` once per `EZPOS_QUEUE_DRILL` value of 201, 1000 and 10000. Use `EZPOS_SQLITE_DRILL=1` with `src/test/deviceSessions.integration.test.ts` and the mobile workspace present.
2. Run `src/test/crossMode.integration.test.ts` to populate the isolated shop. Stop writers. With `PGHOST=127.0.0.1`, the lab port and credentials, and `EZPOS_PG_BIN` set to the absolute PostgreSQL binary directory, run [the restore rehearsal](../../infrastructure/local-server/rehearse-recovery.mjs) from the root. It reads `ezpos_test` and `ezpos_stage_lan`, generates a disposable encryption key, compares isolated targets and leaves them quarantined. This is a test utility, unsuitable for durable backups.
3. Run `npm test` in the desktop, mobile and POS projects. Run the checkout browser suite using isolated origins. Build the merchant preview for the isolated API, then run the merchant catalog test with `E2E_ISOLATED_PORTS=1` and `E2E_CORE_POS_LOAD=1`. Save timings alongside the hardware profile, network conditions and build ID for each approved pilot machine.

## Approved service targets for the initial internal pilot

The owner approved the following targets on 16 December 2026. The approval covers recovery objectives only. Merchant rollout remains on hold.

| Deployment | Approved recovery time | Data loss objective |
|---|---|---|
| Cloud | Within 60 minutes of interruption | Zero lost confirmed sales. Prove durable recovery beyond the latest snapshot. |
| Shop server | Within 30 minutes of interruption | Zero lost confirmed sales. Reconcile every local commitment against the surviving journal or protected copy. |
| Replacement register | Within 60 minutes after reconciliation | Zero lost confirmed sales. Hold the affected register when unuploaded evidence is missing. Measure reconciliation delay separately. |

## Timed recovery validation after approval

16 December 2026 · Lab run on an Intel Core i5-13400F Windows desktop with 32 GB installed memory, PostgreSQL 18.3, the packaged Windows 0.9.0 pilot and an Android API 36 x86-64 emulator with 2 GB RAM. The shop and cloud used separate databases in one disposable cluster. The archive and mirror were separate local directories on this machine. These are single-run lab results.

| Clock | Start and end | Observed | Approved target |
|---|---|---:|---:|
| Cloud | Cloud API stopped through a new shop sale replicated to cloud and acknowledged locally | 54.913 s | 60 min |
| Shop | Shop API stopped through that same acknowledged sale | 53.025 s | 30 min |
| Windows replacement | First shift reconciled through the first confirmed sale on a fresh profile | 2.183 s | 60 min |
| Windows reconciliation | Process stopped after server acceptance through recovery of the original invoice and a balanced close | 1.554 s | Measured separately |

### Recovery beyond the base backup

The [point-in-time fixture](../../infrastructure/local-server/pilot-pitr.mjs) created a fresh password-protected PostgreSQL cluster on loopback. The base backup preceded the first sale. After one sale reached cloud, the cloud API stopped and the shop accepted two more sales. Both applications were stopped before taking the final evidence. The fixture created a named restore point, committed a test marker **after** it, forced a WAL switch and encrypted and mirrored three completed segments. It stopped the original cluster and changed its connection rules to reject clients before starting a replacement.

An initial attempt correctly withheld application startup when PostgreSQL first accepted read-only connections. The fixture now waits for replay to finish, verifies that the server is using the replacement directory, checks that the later marker is absent and compares ordered row hashes for 14 tables per database. The comparison covered invoices, payments, refunds, stock, batches, serials, registers, receipts, budgets, returns, cases and both sync queues.

The rerun passed nine selected paired-server cases. All three shop sales and the cloud’s one confirmed sale were present at the recovery point. The two queued sales synchronized exactly once. A new sale was accepted, replicated and acknowledged. No confirmed sale was lost in this scenario. The mirrored log was complete through the chosen point. The original storage was available long enough to seal the final log segment. Loss of unarchived transactions, simultaneous loss of both copies and independent site failover remain unproven.

### Device recovery

- The [packaged Windows test](../../apps/web-pos/e2e/windows-pilot.spec.ts) killed the app after the server committed a payment but before SQLite received its reply. The original operation recovered one receipt. The server denied replacement with an open shift. After reconciliation, the old station was revoked and lost access before the fresh profile paired. Twenty subsequent cash checkouts took 540 ms at p95 from pressing Confirm Payment through visible success and an empty pending queue. The process working sets summed to 729,628 KiB at the final sample. The SQLite database, WAL and shared-memory files totaled 2,068,056 bytes. The ledger contained 22 sales, 22 payments totaling 2,200 and three units remaining from 25.
- The [Android emulator entry](../../apps/mobile/test/recovery-emulator.tsx) used Expo SQLite with the real allowance, sale key and cash values of an already accepted backend fixture. A live backup took 13.5 ms. The [test runner](../../apps/mobile/test/run-recovery-emulator.mjs) stopped Expo Go and launched a fresh process. The 28,672-byte copy passed integrity and allowance checks. The emulator replayed the original upload and acknowledgement through a loopback relay restricted to those two exact test operations. The same invoice was returned, stock stayed unchanged and a second reconciliation made no further request. Recovery took 120 ms after the fixture loaded and 3.348 s including cold launch. Android reported 184,099 KiB proportional memory after recovery. This tests recovery logic on the emulator. It does not prove a physical phone replacement or a release APK cutover.
- The installed-session suite passed all 15 cases including the emulator exercise. The Android unit suite passed 44 cases and the web unit suite passed 670. The final eight web checkout browser cases passed, including lost-response and card recovery, as did the backend build and web and mobile type checks. The Windows and Android exercises use synthetic data. No real printer or cash drawer command is needed to pass them.

### Repeat the timed exercises

Use the isolated test setup above. Keep the general paired-server run separate from the point-in-time drill. Never supply a production profile or database.

1. For the point-in-time drill, set `EZPOS_PITR_TEST_PORT` to a free loopback PostgreSQL port between 49152 and 65535. Keep API ports 3100 and 3200 free. Use the PostgreSQL binary directory and test environment above. Run this from the backend directory.

   ```powershell
   node --import tsx --test --test-force-exit --test-name-pattern='cloud boots|rotates the stopped|cloud→LAN|preserves purchased|rolls back local stock|LAN→cloud: a LAN sale|records opening|internet recovery|local server failure' src/test/crossMode.integration.test.ts
   ```

   Check for nine passing cases, the two pending sales and the excluded marker in `PITR_EVIDENCE`, then both times in `PITR_REOPEN`. The test leaves stopped scratch clusters in a new `ezpos-pitr-*` temporary directory for inspection. Do not start these copies or use their credentials. Unset the test port before other suites.
2. Follow the [Windows pilot test setup](phase-09-windows-pilot.md) with `EZPOS_REPLACEMENT_DRILL=1` and isolated API and POS origins. Run `npm run test:e2e -- windows-pilot --workers=1` from the POS directory. Record `WINDOWS_REPLACEMENT`.
3. Build the Android test entry from the mobile directory with `node node_modules/expo/bin/cli export:embed --entry-file test/recovery-emulator.tsx --platform android --dev false --bundle-output <absolute-output-file>`. Use an isolated emulator with Expo Go for SDK 55, Android platform tools and a free 127.0.0.1 port 15482. Set `ANDROID_HOME`, `EZPOS_QA_EMULATOR` to its emulator serial and `EZPOS_QA_BUNDLE` to the absolute bundle path. Run the installed-session suite with `EZPOS_SQLITE_DRILL=1`. The runner force-stops Expo Go on the selected emulator. The test bundle is separate from the app entry point.

### Two-drive recovery and checkout fault tests

16 December 2026 · The second recovery exercise used a primary on C: and a synchronous standby on D: on different NVMe drives in the same Windows desktop. The two APIs used separate databases in the same cluster. All transactions were synthetic.

| Service | Observed interruption through a fresh sale acknowledged by both servers | Approved target |
|---|---:|---:|
| Cloud | 26.691 s | 60 min |
| Shop | 25.030 s | 30 min |

The [standby fixture](../../infrastructure/local-server/pilot-pitr.mjs) cloned the primary before the first sale. Pausing replay held a real commit in `SyncRep`. Resuming replay made the committed probe visible on the standby. During the cloud outage, the shop recorded two more sales. After stopping both writers, the test stopped PostgreSQL in immediate mode and fenced the primary. It took no final backup.

An initial run refused promotion because it compared a generic flush position to replay progress. The fixture now checks the end of the last completed commit in the measured WAL range. The passing run found commit `0/8C06770` covered by replay through `0/8C1D708`. All 14 table comparisons per database matched before and after promotion. All three shop sales survived, including the one already on cloud. Both pending sales replicated exactly once, and a fresh checkout succeeded. All nine selected paired-server cases passed. The test reads the commit position before interrupting PostgreSQL. A real site loss still requires independent evidence of the last protected commit. The timings exclude operator response and loss of the host.

The [scanner drill](../../apps/web-pos/e2e/core-pos-load.spec.ts) exposed a checkout defect. A quote refresh rebuilt the keyboard scanner midway through a ten-digit scan. The server received only the last four digits, which could match another product. The [scanner hook](../../apps/web-pos/src/features/barcodes/scanning/useBarcodeScanner.ts) now preserves input across renders with unchanged scanner settings and clears partial input when capture is disabled. Two new unit tests cover both cases.

On the 10,000-product fixture, the browser dropped one lookup and verified that the cart stayed unchanged. The retry and 19 more distinct off-page scans each added the expected item once. The measured p95 from starting browser input through a visible cart line was 266 ms over 20 successful scans. A scan during payment left the cart unchanged. These measurements include browser automation and exclude a physical scanner.

The [bridge worker](../../apps/hardware-bridge/scripts/recovery-worker.mts) ran in a separate process with a real command API and a simulated TCP printer. Four cases passed. Process exits immediately before and after final acknowledgement recovered the same completed command. An exit after sending bytes but before saving the result left a dispatch marker. After the real command deadline passed, a fresh worker reported no pending receipt and the server marked the command `unknown_outcome` for human review. A refused connection ended in `failed`. Repeating each original request returned its original command ID. No case dispatched twice. TCP delivery cannot confirm that a physical drawer opened.

The web regression run passed 672 unit tests, 43 browser cases and the separate two-API concurrency case. All 31 hardware bridge unit tests passed. The backend, web POS and bridge type checks passed, including separate checks of the scanner and bridge test scripts.

#### Repeating the fault tests

- For the standby case, use the same isolated PostgreSQL 18 setup and nine-case command as the point-in-time exercise. Install the PostgreSQL binaries with `pg_walinspect` available. The fixture creates the extension only in its disposable cluster. Set `EZPOS_PITR_TEST_PORT` and `EZPOS_TEST_STANDBY_PORT` to distinct unused ports in 49152–65535. Set `EZPOS_TEST_STANDBY_ROOT` to an existing absolute scratch directory on a different drive from the system temporary directory. Verify the drives are separate physical disks. Require `STANDBY_READY`, `STANDBY_WAL` with coverage, `STANDBY_EVIDENCE` and `STANDBY_REOPEN`. Leave both stopped scratch clusters isolated. Clear all three variables before other tests.
- For the scanner, build the merchant preview against the isolated API. From the POS directory set `E2E_ISOLATED_PORTS=1`, `E2E_CORE_POS_LOAD=1` and `E2E_SCANNER_DRILL=1`. Run `npm run test:merchant -- --grep "measures large"` and record `SCANNER_DRILL`.
- For the [bridge test](../../apps/hardware-bridge/scripts/e2e-check.mts), use the disposable migrated `ezpos_test` database at 127.0.0.1. The test seeds a trial plan and a synthetic business. Set `NODE_ENV=test`, `INTEGRATION_TESTS=1` and `EZPOS_BRIDGE_RECOVERY_DRILL=1`. Run `npm run e2e` in `apps/hardware-bridge`. The test uses temporary credentials and a loopback TCP listener. No physical output is required.

### Interrupted synchronization and device restart

16 December 2026 · Isolated test databases and synthetic transactions.

#### Cloud receipt lost during a shop restart

A [loopback relay](../../apps/api/src/test/shopLink.ts) withheld a successful upload response after the cloud saved the first sale. The [paired-server test](../../apps/api/src/test/crossMode.integration.test.ts) verified the cloud receipt and the shop's unacknowledged event independently. It then stopped the shop process and interrupted subsequent requests from the shop. The cloud remained online. The shop restarted with its original database and accepted a second cash sale while still disconnected. At that point both operations were pending at the shop and only the first was recorded on cloud.

| Measurement | Observed |
|---|---:|
| Shop stop through a completed offline sale | 4.518 s |
| Reconnection through acknowledgement of both pending sales | 117.225 s |
| Withheld reply through a fresh third sale acknowledged at both ends | 125.047 s |

All eight selected cases passed. Each database had three sales with matching operation keys, receipt digests and original identifiers, one cash payment of 100 per sale and a net reduction of three units. The original cloud receipt and application timestamp were unchanged. All three events were acknowledged. The cloud row was identified by the remote ID on its receipt because the two databases assign their own sale IDs.

The interrupted worker's two-minute delivery lease expired on the normal clock. No queue timestamps were changed. During that interval a local pending status can coexist with an accepted cloud sale. Check the original receipt before collecting again. The timing covers an application restart and simulated link failure on one computer. It excludes physical network equipment and staff response time.

To repeat, use the disposable PostgreSQL and backend environment for the point-in-time drill above, with no standby variables set. Set `EZPOS_PITR_TEST_PORT` to a free test port and `EZPOS_LINK_DRILL=1`. This mode uses the disposable cluster without taking a backup or performing a restore. From the backend directory run

```powershell
node --import tsx --test --test-force-exit --test-name-pattern='cloud boots|rotates the stopped|cloud→LAN|preserves purchased|rolls back local stock|LAN→cloud: a LAN sale|records opening|network partition' src/test/crossMode.integration.test.ts
```

Require `LINK_PENDING` and `LINK_RECOVERED` and check the test exit status. Unset both flags afterwards. This mode ends after the partition case because it consumes stock used by the other scenarios. Run the normal paired suite separately.

#### Android restart with the live SQLite database

On an isolated API 36 emulator, the [test app](../../apps/mobile/test/recovery-emulator.tsx) committed an offline cash sale in WAL mode with full synchronization. It began another transaction that would have restored one unit of spent allowance. The [runner](../../apps/mobile/test/run-recovery-emulator.mjs) checked the transaction was open, force-stopped Expo Go without closing the connection, rebooted the Android guest and verified a changed boot ID.

The guest restarted in 20.323 s. The original 28,672-byte database passed the SQLite integrity check and contained one pending sale and zero remaining allowance. The unfinished change rolled back. Two passes through reconciliation made one upload and one resolution call. The server returned the original invoice, recorded the device confirmation and retained the expected stock of 18. Total time from stopping the app through confirmation was 26.372 s. The synthetic sale was already accepted on the server to simulate loss of the first reply.

The installed-session suite passed all 15 cases with the live journal and all 15 again with the original backup-copy path. The 44 Android unit tests passed. This exercise uses an emulator and Expo Go. It covers abrupt app exit followed by an orderly guest reboot. Physical power interruption and recovery of a signed release build remain open.

To repeat, rebuild the test entry and follow the Android steps above using a dedicated disposable emulator. Set `EZPOS_QA_REBOOT=1` only for this run. The runner reboots the entire selected emulator. Require an open transaction in the prepare result, `ANDROID_GUEST_RESTART` and a verified recovery result. Unset the flag and rerun for the backup-copy path.

#### Regression checks

With the fault simulation disabled, all ten selected paired-server cases passed, including enrollment, rotation, offline burst, restart and replacement. All eight web checkout browser cases passed, including lost cash and card responses. Backend and Android type checks and the package boundary check passed. The network exercise also rejected an incomplete setup and a conflicting standby configuration.

### Standalone Android checkout under full disconnection

16 December 2026 · Isolated lab only. The API 36 x86-64 emulator ran the app's normal `index.ts` entry with its embedded Hermes bundle. The APK used the release build variant and the Android debug signing key. APK Signature Scheme v2 verification passed. The app started without Expo Go, Metro or an API connection. This covers the standalone lab package. Merchant signing, physical power loss and field performance remain unverified.

| Exercise | Stop through visible recovery | Cash waiting to upload | Unused reservation |
|---|---:|---:|---|
| Force-stop and relaunch in airplane mode | 4.863 s | BDT 10 | Blocked until online verification |
| Force-stop, reboot Android and relaunch in airplane mode | 52.376 s | BDT 10 | Blocked until online verification |

Each exercise began on its own shift with two BDT 10 reservations. The cashier recorded one cash payment after disconnecting. The [cold-launch test](../../apps/mobile/test/offline-cold-launch.mjs) checked airplane mode and the absence of usable default routes before and after the interruption. Both original operation IDs, their respective states and the pending amount survived. The timings include automation and screen inspection. The second includes a full emulator reboot, verified by a changed boot ID.

On each reconnection the app uploaded the saved payment and acknowledged the original receipt automatically. In the first shift, two manual syncs left the invoice, stock and cash unchanged. Returning to **Register** refreshed the shift and allowed the unused reservation to take cash again. The tester returned that reservation unused in each shift. A third shift completed a connected checkout.

PostgreSQL confirmed three distinct invoices, each with one item and one BDT 10 cash payment. Stock went from 30 to 27. Two grants were confirmed and two released. Allocated and consumed quantities both ended at two, leaving zero outstanding. Each shift opened at zero, expected BDT 10 and closed with BDT 10 counted and zero variance. These are synthetic closes. They do not constitute merchant approval.

The Android type check and 44 unit tests passed. All eight web checkout browser tests passed again, including lost cash and card responses. Package boundaries passed.

#### Repeat the standalone test

1. Use a throwaway copy of the mobile project and its sibling POS core. Keep `index.ts` as the entry. Give the copy the package ID `com.ezpos.mobile.pilot.lab`. Install the locked dependencies and run Android prebuild in that copy. Use a disposable migrated database and the existing [Android offline setup](phase-10-3-android-offline.md) with a synthetic account, branch and allowance.
2. Build against the isolated HTTPS API using `EXPO_PUBLIC_EZPOS_ORIGIN`. This run used the emulator host alias `10.0.2.2` on port 15482 with a temporary TLS certificate trusted only for that address in the lab copy. The build used Java 17, Gradle 9.0.0 and `gradlew.bat :app:assembleRelease -PreactNativeArchitectures=x86_64`. The React Native Gradle plugin's Foojay resolver in the disposable copy was updated from 0.5.0 to 1.0.0 to fix a Gradle configuration error. No shipping dependency or trust configuration was changed.
3. Verify the APK with `apksigner verify --verbose` and install it only on a dedicated Android emulator. The tested version was 0.10.0, SHA-256 `84b9a1d53c34353d21d3e3e5326496be759c9d984718d7558514c04e6331d27e`. A new certificate or rebuild changes this hash.
4. Set `ANDROID_HOME` and `EZPOS_QA_EMULATOR` to the local SDK path and emulator serial. Use the English UI and a display large enough to show both basket IDs and statuses together. The test used 720 × 1520 at 210 dpi. Open a zero-cash shift, reserve two baskets, enable airplane mode with Wi-Fi off, record one payment and show **Offline baskets**. From the repo root run `node apps/mobile/test/offline-cold-launch.mjs`. Require `ANDROID_OFFLINE_COLD_LAUNCH` with two unchanged IDs and new cash collection blocked.
5. Restore connectivity, verify the receipt and zero pending balance, return the unused basket and reconcile the shift. Repeat on a fresh shift with `EZPOS_QA_REBOOT=1` to reboot the entire selected emulator. Clear the variable afterwards. Open a third shift for a fresh connected checkout. Compare all grants, tenders, stock and shift balances before signing out.

### Encrypted archive recovery on a separate drive

16 December 2026 · Isolated lab. PostgreSQL 18.3 ran on C: and the encrypted mirror and replacement databases were on D: on a second physical NVMe drive. The same Windows host ran both APIs. No physical disk was disconnected.

PostgreSQL invoked the existing [archive helper](../../infrastructure/local-server/archive.mjs) automatically for completed write-ahead log (WAL) segments with the mirror required. A base backup preceded the first sale. The [recovery fixture](../../infrastructure/local-server/pilot-pitr.mjs) collected the reference data after stopping the writers, marked the recovery point, wrote a later test marker and switched WAL segments. It waited for confirmation that PostgreSQL had archived the required segment before stopping the database in immediate mode. The replacement used only the mirrored base and log files and the separate lab key. No final copy from the original storage was needed after shutdown.

The fixture now pauses recovery at the named point and proves that a write fails. Before permitting promotion it checks the replacement directory, ordered row counts and hashes for 14 tables per database, pending sale count and exclusion of the later marker. It repeats the comparisons after promotion. These checks belong to the test harness. A merchant installation still requires an operator to verify the recovery point and fence the old writer.

| Failure introduced | Result |
|---|---|
| Missing final WAL file | Recovery refused. No output file appeared. |
| Modified encrypted WAL file | Authentication failed. No output file appeared. |
| Wrong base backup key | Authentication failed before tar extraction. |
| Authenticated restore to the earlier point | The read-only database contained zero of the three expected shop sales. The fixture rejected it and stopped it without promotion. |
| Required destination unavailable in the [command test](../../infrastructure/local-server/operations.test.mjs) | The helper returned failure and preserved the original input and encrypted archive. Two retries after the destination became available preserved identical encrypted copies. The recovered bytes matched the input. |
| Conflicting file at the final segment name on the second drive | PostgreSQL reported the failure after 392 ms. The original WAL and local encrypted copy remained available. The conflicting file was unchanged. Once the fixture removed its own test file, PostgreSQL retried and confirmed the required mirror in 1.545 s. |

The first continuous-archive run passed nine paired cases. Cloud recovery took 53.695 s and shop recovery took 52.136 s, including the deliberately outdated restore. The separate manual archive regression passed the same nine cases. Its recovery times were 36.321 s for cloud and 34.698 s for shop. Both exercises reopened through a new acknowledged checkout. All three original sales survived, one already on cloud and two awaiting delivery at the shop.

**Scope of the result.** The archive covered the selected recovery point. A newer sale could still be absent if the primary were lost before its segment reached the mirror. The fixture used pre-interruption reference data and a random key retained by the test runner and supplied to the archiver through the server environment. This test does not establish off-host durability, recovery of unarchived transactions or availability of credentials after a site loss.

The run with the destination conflict passed all nine paired cases. A fresh checkout was acknowledged on both sides after 55.664 s of cloud interruption and 54.132 s of shop interruption. The two pending sales replicated exactly once. All 20 local-server tests and eight web checkout browser tests passed, along with the backend type check and workspace boundary check.

#### Repeat the archive exercise

Use the disposable PostgreSQL configuration and nine-case command under **Repeat the timed exercises**. Set `EZPOS_TEST_ARCHIVE_ROOT` to an existing, absolute scratch directory on a separate drive from the system temporary directory. Leave the standby and network drill flags unset. The test creates a unique `ezpos-archive-*` directory and starts only local disposable clusters. Keep the test copies isolated. Clear the archive root and PITR test port before other suites. Run `node --test infrastructure/local-server/*.test.mjs` from the repository root with OpenSSL on the executable path for the HTTPS test.

Watch for `ARCHIVE_BLOCKED` followed by `ARCHIVE_PROTECTED` for the same run. The first failure in the PostgreSQL log is intentional in this test. Require `ARCHIVE_REJECTED`, `ARCHIVE_STALE_REJECTED`, `PITR_EVIDENCE`, `PITR_REOPEN` and nine passing cases. A conflict on a real backup destination requires investigation. Preserve both files and verify the source identity before any corrective action.

### Primary interruption during cash checkout

16 December 2026 · Isolated PostgreSQL 18.3 primary and synchronous standby on two drives in the same Windows machine.

The [paired-server exercise](../../apps/api/src/test/crossMode.integration.test.ts) first established a cloud-confirmed sale and a second shop sale accepted during a cloud outage. For the next checkout, the [standby fixture](../../infrastructure/local-server/pilot-pitr.mjs) identified the database writer, paused standby replay and observed the writer waiting for synchronous replication. It matched the writer’s transaction ID to its commit record and waited until the standby had received the record without applying it. The test then stopped the primary immediately, fenced it and stopped the shop API.

The cashier received no HTTP response. The standby had received commit `0/8C3D7C8` but had replayed only through `0/8C3A9B8`. The sale was still invisible. The fixture refused promotion until replay covered the commit. It verified one pending sale for the interrupted key, one cash payment of 100, one unit and the original outbox event. It compared 15 tables per database across promotion, including individual sale items. These are checks in the test harness. They do not configure automatic failover on deployed servers.

| Check | Observed result |
|---|---|
| Two simultaneous retries of the identical cash checkout | Both returned the original sale ID, invoice number and paid amount. The original receipt digest and event ID were unchanged. |
| Same key with a changed basket and cash amount | HTTP 409. No additional stock debit. |
| Reconciliation followed by a fresh sale | Both pending sales were acknowledged. Across the two recovered sales and the fresh checkout, each ledger showed three matching receipts, three payments totaling 300 and three units deducted. Cloud recorded one inbox entry for the interrupted event. |
| Time to the fresh sale acknowledged at both ends | 13.831 s from database interruption at the shop and 14.654 s from stopping the cloud API. Both met the internal pilot targets. |

All eight selected paired cases passed after correcting a test assertion to read the sale ID from the nested sale object. With the checkout interruption disabled, the standard standby regression passed all nine cases and reopened in 19.969 s at the shop and 21.547 s in cloud. The backend type check, 20 local-server tests, eight web checkout browser tests and package boundary check passed. Five incompatible or incomplete drill setups were rejected.

**Operational limit.** A missing response cannot establish whether cash was recorded. Preserve the original operation key and verify the payment before collecting again. The test deliberately waited until the standby had the complete commit and read its position from the primary before shutdown. It cannot establish the outcome of an operation whose commit never reached the surviving storage. Real site loss and physical power interruption remain unverified.

#### Repeat the checkout interruption

Use the two-drive standby setup above with a fresh disposable PostgreSQL cluster. Set `EZPOS_TEST_CHECKOUT_CRASH=1`. Leave the archive, network and desktop drill flags unset. Run this command from the backend directory.

```powershell
node --import tsx --test --test-force-exit --test-name-pattern='cloud boots|rotates the stopped|cloud→LAN|preserves purchased|rolls back local stock|LAN→cloud: a LAN sale|records opening|in-flight checkout' src/test/crossMode.integration.test.ts
```

Require eight passing cases and two `STANDBY_WAL` records for the same commit, first with coverage false and then true. Require `CHECKOUT_REPLAY`, `STANDBY_EVIDENCE` and `CHECKOUT_REOPEN`. Clear the crash flag before the normal standby exercise. Clear all standby and test port variables before other suites.

### Primary loss before the standby receives the checkout

16 December 2026 · Isolated PostgreSQL 18.3 · Two drives on the same Windows host

The shop had one cloud-confirmed sale and one locally confirmed cash sale awaiting upload. The fixture held the next cash checkout at its database insert, disconnected only the disposable standby and verified that the replication connection was gone. It released the insert, observed the checkout writer waiting for synchronous replication and identified its commit by transaction ID. It then stopped and fenced the primary and stopped the shop API. The cloud API was already offline.

| Evidence | Result |
|---|---|
| Primary transaction log | The checkout committed locally at `0/8C15428`. The cashier received no HTTP response. |
| Surviving standby | Both receive and replay stopped at `0/89954B8`. The interrupted key had no sale row. The recovery check refused promotion and PostgreSQL rejected a write with SQLSTATE `25006`. Both APIs stayed offline. |
| Earlier sales | Two shop sales and one cloud sale remained. The pending sale kept its original invoice number, sync UUID, receipt, cash payment of 100 and queued event. Counts and hashes matched across 15 tables in each database before the insert and after the failure. |
| Operator decision | Keep checkout closed. Preserve the original operation key and cash evidence. Reconcile against an independent transaction record or recover the missing log before deciding whether to retry or collect. |

The test observer read the commit position **before** the primary failed. The surviving database alone could not establish the outcome. The drill ended with one unresolved checkout and no reopening time. Exclude it from successful recovery timings. This verifies a decision in the lab procedure. It does not establish automatic failover protection or recovery on an independent host.

Both runs passed all eight cases each, including seven common setup and regression cases. In the control run the standby had received commit `0/8C15E00` and applied it after primary loss. Two retries returned the same receipt. Reopening through the first new acknowledged sale took 17.513 s at the shop and 18.321 s in cloud. All eight browser checkout tests passed against both the compiled backend and the backend running from source. The 20 local-server tests, backend type check and package boundary check passed.

To repeat, use the same command and dedicated standby setup as above with a fresh cluster and `EZPOS_TEST_CHECKOUT_CRASH=missing`. Require eight passes, `STANDBY_WAL` with coverage false and `CHECKOUT_HELD` with a read-only standby and one unresolved checkout. There must be no `CHECKOUT_REOPEN` record. Clear the flag after the run.

### Recovery when the stopped primary’s storage survives

16 December 2026 · Disposable PostgreSQL 18.3 primary and standby · Synthetic cash sales

The [standby fixture](../../infrastructure/local-server/pilot-pitr.mjs) repeated the missing-commit exercise on a fresh cluster. It confirmed that the shop had no response, the standby refused writes and promotion was blocked. The last replayed position was `0/88F81C0`. The missing commit ended at `0/8BF2980`.

This time the primary’s disk was readable. With the original server stopped and fenced, the fixture checked the cluster identity, encrypted one surviving write-ahead log (WAL) segment and authenticated it on recovery. PostgreSQL restarted in standby mode with streaming disabled. Replay reached the missing commit from that file. Before promotion the fixture verified the original key, receipt, payment of 100, one unit sold, outbox entry and queue depth. Counts and hashes of 15 tables per database matched across promotion.

Two simultaneous retries returned the same invoice. A changed basket returned HTTP 409. Two pending sales reached cloud exactly once and a new checkout was acknowledged at both ends. The shop took **18.822 s** and cloud took **20.606 s** through the new acknowledgement. All eight selected cases passed.

The fixture captures the required log range and system identifier before stopping the source. It handles a short gap of at most one segment’s length. The surviving file came from the original disk. If the log is lost, the checkout remains unresolved and the hold still applies. No automatic recovery behavior was added to deployed servers.

Repeat with the [checkout interruption command](#repeat-the-checkout-interruption) and `EZPOS_TEST_CHECKOUT_CRASH=salvage`. Require `CHECKOUT_HELD`, `CHECKOUT_LOG_STAGED`, coverage for the same commit, `CHECKOUT_REPLAY`, `STANDBY_EVIDENCE` and `CHECKOUT_REOPEN` in that order. Run `missing` on a separate fresh cluster to verify the hold when the file is unavailable. Clear the flag between drills.

### Replacement Android installation and printer reconnection

- **Android replacement.** The [installed-session test](../../apps/api/src/test/deviceSessions.integration.test.ts) used a Node SQLite backup and the real backend API. Verifying the copy against the accepted sale, reconciling grants and closing the old shift took 71 ms. From reconciliation through revocation, fresh installation credentials, pairing, opening the drawer session and the first successful connected sale took 111 ms. The old token failed. The replacement could not reserve offline stock without its own approval. A repeated payment returned the same invoice and the shift balanced. Of 22 original units, two sold offline and one on the replacement left 19. Ten units remained reserved across the other counters. The separate missing phone was still barred from replacement. These are automated API timings. They exclude hardware provisioning, app installation and human reconciliation.
- **Printer reconnection.** The [bridge exercise](../../apps/hardware-bridge/scripts/e2e-check.mts) reopened the simulated TCP endpoint on the same loopback port after connection refusal. Repeating the earlier requests before and after a fresh command preserved the failed and unknown outcomes and sent no additional bytes. Only the new request caused a single dispatch. All five bridge fault cases passed. A TCP write cannot prove paper output or physical drawer movement.

Repeat the installed-session suite with `EZPOS_SQLITE_DRILL=1` and the Android pilot schema. Require `ANDROID_REPLACEMENT` and no skipped tests. Use the [bridge setup](#repeating-the-fault-tests) and require the `reconnected` case as well as the original four cases.

### Remaining field validation

**Field qualification is deferred. Production rollout remains on hold.** No merchant pilot workstation was identified, no physical Android phone was attached and the only printer driver was Microsoft Print to PDF. Physical scanner, printer, drawer, network outage, power-loss and site-recovery performance have no sign-off. Repeat the approved workload on designated equipment, including real peripheral faults, measured operator response and a separate recovery destination. Verify the last off-host protected commit before claiming zero loss. Keep any missing device’s unverified work fenced until reconciled.

For each field run, record the site, operator, device models, software build, fault and timestamps. Save sanitized evidence with the run. Leave the result open if any required evidence is unavailable.

| Field exercise | Evidence required before sign-off |
|---|---|
| Cloud or shop loss | Interruption, detection, isolation and reopening times. Show that the old writer cannot accept traffic. Compare the independent commit record, invoices, tenders, inventory and queue against the restored host. Record the first new sale acknowledged at both ends. |
| Network interruption and power loss on pilot equipment | Original operation keys and queue depth before and after the interruption. Show that replay produces one receipt and one stock movement per sale. Record backlog drain and review unresolved payments before resuming collection. |
| Windows or Android replacement | Record reconciliation time separately. Verify the old device is fenced, unspent allowances are accounted for, and the replacement can complete its first sale. Keep unknown local activity on hold. |
| Counter peripherals | Record physical scan-to-cart p95, incorrect or missing items, printed receipts and observed drawer actions. Check disconnection and reconnection. For uncertain output, verify the original result with the operator before any manual repeat. |
