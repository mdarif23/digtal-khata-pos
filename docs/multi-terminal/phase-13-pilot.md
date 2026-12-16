# Phase 13 — Internal pilot, upgrade and reconciliation

16 December 2026 · Release lead and merchant operations · **Isolated development approved. Production rollout on hold.**

The owner authorized software work in the isolated lab. Physical tests, external enrollment, signed distribution, merchant pilots and production changes remain deferred. The existing web POS remains available. The [Phase 12 field checklist](phase-12-recovery-and-limits.md#remaining-field-validation) and [offline limits](checkout-ownership.md#approved-disconnected-limits) still apply.

**Phase 13.4** completed the isolated group and support drills. See the [release record and rollback procedure](phase-13-handover.md), [cashier guide](phase-13-shift-guide.md) and [redacted evidence](phase-13-4-evidence.json). The production hold and legacy reader requirements remain in force.

The [final software audit](failure-drills.md) records all 12 failure drills, the web queue ownership fix and the verification results. Physical tests and merchant rollout remain deferred.

The subsequent [release candidate checks](release-candidate-lab.md) cover clean builds, database isolation, Windows profile recovery guards, Android permissions and web checkout regressions. They do not authorize distribution.

## First release record

| Item | Lab decision |
|---|---|
| P13.1 upgrade path | Start the current API reader first. Prove that the older client can sell, then take its pending version 1 checkout forward. Require a matching receipt and balanced close before allowing the candidate to start a new sale. Rehearse rollback with another pending checkout. |
| P13.2 group | Alpha only. One synthetic shop, one Windows till, connected cash at BDT 100 per sale, mock payment provider, loopback PostgreSQL and API. New payment types, offline native writes and high-risk capabilities remain disabled. |
| P13.3 close review | [Three simulated closes per group](phase-13-3-reconciliation.md) cover four groups and 15 drawer sessions. Each merchant still needs three consecutive business closes. |
| P13.4 expansion | [Controlled lab groups](phase-13-handover.md) passed. One additional synthetic shop received a temporary allowance. The control stayed connected-only. No active test approvals remain in this drill. Real expansion is held. |
| Support and rollback | Preserve the original installation, protected profile and SQLite journal. The tested rollback covers version 1 cash checkouts only. No downgrade of a newer schema or untested operation is authorized. |

### Tested compatibility

Both historical packages reported 0.9.0. Identify the actual package by the SHA-256 digest of `resources/app.asar`. These are unsigned development packages. The digest identifies the archive and does not certify the installer.

| Role | Version | Archive SHA-256 |
|---|---|---|
| Previous reader and rollback target on an established profile | 0.9.0 | `4f350dc0e2a72abd311d941149c5f1990e3c9933664765d18d385724c3f299d4` |
| Original comparison build | 0.9.0 | `8657abbb8c434e29e55d7ed691aed7cf919884e7ab5241b036934bbb04bafdef` |
| Patched lab candidate | 0.9.1-alpha.1 | `d8518356cf50dbc9d2ae2b80c69d7bd2f8d03b722669d7f0a86f04bbb93d2377` |

The candidate reused the comparison build's Electron runtime and bundled POS UI. The lab repackaged the main process, preload and setup shell from this workspace. The version override applied only to that lab artifact. The backend ran from the working tree based on `506c0c58`. The 949 non-test TypeScript files in `ezPosBackend/src` matched the lab copy. Their combined SHA-256 was `cb06676434d78cc3ed843b230f637ffe674d81ed17d42c045e72ecc96097de4f` using sorted relative paths with forward slashes, a zero byte, LF-normalized UTF-8 contents and another zero byte for each file.

## First-launch incident

**Retirement update.** After verified read-only replay recovered both paid receipts, the owner approved [formal retirement](legacy-windows-recovery.md#formal-retirement) of the two isolated Windows installations. Both dedicated terminals are inactive and both installed sessions are revoked. Keep the original profiles, backups and receipts for evidence only. The two uncounted shifts remain open.

Two independent runs killed the legacy app after the API accepted its first sale. The next build could not open the protected session. Both profiles lacked Chromium's saved Windows key. Each retained one SQLite operation in `sent` state. A read-only check of each original key found one server sale, one BDT 100 cash payment, one unit deducted and an open shift. Both profiles remain isolated with unresolved local acknowledgements. No duplicate sale, synthesized acknowledgement or forced close was used to clear them.

The old setup could report readiness about ten seconds before the profile key appeared on disk. A clean exit and verified resume before the first shift prevented this failure on the legacy build. The [candidate](../../ezPosDesktop/src/main/register.ts) now waits for [Windows profile persistence](../../ezPosDesktop/src/main/profile.ts) before creating its first vault, pairing or saving printer settings. A timeout blocks setup. Existing vaults must still decrypt. A missing vault with recorded checkout history blocks new pairing. The check depends on the pinned Electron runtime's Windows profile format. Repeat qualification when upgrading Electron.

**If a legacy profile fails to open**, stop the till and preserve the entire profile. Never replace its key, re-pair over existing work or collect again based on a missing response. Have a manager match the operation to the server payment, invoice, cash and stock using [receipt recovery](phase-12-recovery-and-limits.md#find-a-checkout-without-collecting-twice). Keep unresolved work quarantined. A new installation cannot recreate a missing key.

## Rehearsal and stop conditions

The [Windows rehearsal](../../pos/e2e/windows-upgrade.spec.ts) withholds a successful response inside Electron and stops the process. It checks the journal read-only between launches. The next build must send the unchanged saved payload and recover the original sale ID and invoice. It then repeats the fault in the opposite direction. The final shift verifies a new connected sale after recovery.

| Close within one run | Expected cumulative sales | Cash collected after change | Units remaining | Pending |
|---|---:|---:|---:|---:|
| First interrupted checkout recovered | 1 | BDT 100 | 9 | 0 |
| Reverse transition recovered | 2 | BDT 200 | 8 | 0 |
| New checkout after recovery | 3 | BDT 300 | 7 | 0 |

Every close requires one original invoice, matching payment, sale movement and balanced drawer per shift. The fixture requires zero dues, refunds, online reservations, unacknowledged uploads and hardware commands. Earlier receipts and payloads must remain unchanged. This workload does not qualify nonzero refunds, dues or online reservations.

**Observed on 16 December 2026.** The established-profile run and the candidate-first run both matched all three rows above. Each run used a separate synthetic business. In each direction the reader recovered the same sale and invoice without another stock deduction. The original Windows replacement test passed with 20 subsequent checkouts at 619 ms p95. The replacement took 12.088 s from reconciliation through its first sale. Nine desktop tests, 672 web POS unit tests and ten web browser cases passed. The ten browser cases passed with the lab Windows pilot disabled and again with it enabled. Desktop and upgrade-test type checks and package boundaries passed. The two pre-fix incidents remain separate from these passing runs.

Stop expansion on any duplicate charge, missing accepted sale, cross-business exposure, unsafe stock reset, unexplained financial difference or unverified pending work. Pause enrollment first. Keep the compatible API, receipt lookup and recovery paths available. Stop affected new writes and reconcile before resuming. Do not turn off the Windows API while it is still needed for pending receipts.

### Repeat in the isolated lab

Use the [disposable test environment](phase-12-recovery-and-limits.md#reproduce-in-an-isolated-lab) with local `ezpos_test`, fresh synthetic businesses, explicit loopback origins and `INTEGRATION_TESTS=1`. Set `EZPOS_NATIVE_ENROLLMENT=true` and `EZPOS_WINDOWS_PILOT=true` only for the lab API. Set `EZPOS_UPGRADE_FROM_EXE` and `EZPOS_PILOT_EXE` to the absolute paths of the older and candidate unpacked executables. Never supply an existing cashier profile.

1. From the root run `node --test ezPosDesktop/test/profile.test.cjs` and `npm run check --prefix ezPosDesktop`.
2. With `EZPOS_UPGRADE_DRILL=1`, run `npm run test:e2e -w pos -- windows-upgrade --workers=1`. Require three `PILOT_CLOSE` records and one `WINDOWS_UPGRADE` record with distinct archive identities.
3. Run again with `EZPOS_FIRST_LAUNCH_DRILL=1`. This starts on the candidate without a prior graceful exit. Require the same ledger results in the reverse build order.
4. With `EZPOS_REPLACEMENT_DRILL=1`, run the original `windows-pilot` test. Repeat `pos-checkout` and `queue-recovery` with the native pilot flags off and on. Stop the disposable services and clear the lab flags.

## P13.2 — Internal pilot groups

16 December 2026 · Isolated software rehearsals only · Release lead and operations review pending

The four groups used distinct synthetic businesses. The lab ran on one Windows desktop with an Intel Core i5-13400F, 32 GB RAM, Node 26.13 and PostgreSQL 18.3. The Windows tests used the 0.9.1-alpha.1 package above and fresh profiles. All service calls used local test servers. Jobs and real payment providers were disabled. No physical peripheral, merchant installation, external storefront or payment network participated.

| Group and connection | What the lab verified | Fallback for the operator |
|---|---|---|
| Single Windows till connected to the cloud API | The candidate-first [upgrade drill](../../pos/e2e/windows-upgrade.spec.ts) recovered two lost responses across rollback and upgrade. Three synthetic closes produced three receipts, BDT 300 in cash, seven units left from ten and zero pending sales. | Keep the existing profile and the compatible reader. Check the original receipt before retrying. Do not re-pair or clear local data. |
| Phone-only shop with a simulated Android installation | The [mobile SQLite code](../../ezPosMobile/src/platform/allowances.ts) ran under Node with an isolated Android session. An unapproved reservation failed. A verified backup retained one BDT 100 cash basket. Closing early was refused. The server accepted the first upload and the test dropped its response. With enrollment and new offline allowances paused, the same key recovered the original invoice. A further sync sent nothing. The shift balanced, two of three units remained and the basket was confirmed. | Pause new allowances and preserve the original session. Keep upload and receipt resolution available. If access or the original device is lost, hold the reservation and escalate for reconciliation. |
| Two Windows tills connected to one shop server | Two separate cashiers each recorded BDT 100 while the cloud API was down. Both shop events were pending. Stopping the shop API made product requests unavailable. After restart both receipt digests and cashier, counter and shift assignments matched across shop and cloud. Both drawers closed at BDT 100 with zero variance. Eleven of 13 units remained on both sides. | During a cloud outage use the assigned shop server only. If the shop server is unavailable, stop connected sales. Do not switch a till to the cloud or re-enter its sale. Check both receipts and close acknowledgements after recovery. |
| Mixed storefront branch with a web till | The real commerce service and web sales API shared three units. Duplicate order submission created one hold. A second cash-on-delivery order confirmed twice consumed one unit and retained a BDT 100 unpaid balance. The web till sold one unit and could not sell the held unit until cancellation. Retrying the cancelled order did not recreate the hold. Two paid invoices closed at BDT 200, zero variance and zero remaining units. Another business received HTTP 404 for the original receipt. | Preserve online reservations and check the order state before reselling. Separate outstanding delivery collections from drawer cash. Escalate discrepancies without overriding stock. |

The [phone and storefront tests](../../ezPosBackend/src/test/internalPilot.integration.test.ts) check individual operation keys, payment and cash entries, sale movements, remaining stock, refunds and shift totals. The phone test simulates a lost reply at the client boundary. The storefront test uses the internal order service and the HTTP sales API. These runs do not exercise a physical phone, a merchant checkout website or a real courier.

### Repeat the internal pilot

Use the same isolated environment as P13.1 with a migrated disposable `ezpos_test` database on `127.0.0.1`, the optional Android pilot schema, the mobile workspace, `NODE_ENV=test`, `INTEGRATION_TESTS=1`, `JOBS_ENABLED=false`, `PAYMENT_PROVIDER=mock` and test-only credentials. Keep the products, profiles and stores synthetic.

1. Repeat the candidate-first Windows exercise. Run the web browser cases before and after changing the lab pilot switches.
2. From `ezPosBackend`, set `EZPOS_INTERNAL_PILOT=1` for the next command only. Run `node --import tsx --test --test-force-exit src/test/internalPilot.integration.test.ts`. Require both cases to pass without skips and both `PHONE_PILOT` and `MIXED_PILOT` records. The switches used by this fixture are confined to its test process.
3. For the [two-counter exercise](../../ezPosBackend/src/test/crossMode.integration.test.ts), use the absolute candidate executable in `EZPOS_PILOT_EXE`. Enable `EZPOS_DESKTOP_LAN_TEST=1`, `EZPOS_WINDOWS_PILOT=true` and `EZPOS_NATIVE_ENROLLMENT=true` in the test process. Set `EZPOS_PG_BIN` to the PostgreSQL 18 binary directory and `EZPOS_PITR_TEST_PORT` to a free high port for a **fresh disposable cluster**. Keep ports 3100 and 3200 free. Leave archive, standby and link drills off. The paired suite recreates its stage databases. Run the following from `ezPosBackend`.

   ```powershell
   node --import tsx --test --test-force-exit --test-name-pattern='cloud boots|rotates the stopped|cloud→LAN|Windows tills' src/test/crossMode.integration.test.ts
   ```

4. Require four passes and `LAN_PILOT` with two counters, two closes, two queued sales during the outage and none pending afterward. Stop the test services. Keep the original protected profiles isolated if a receipt or acknowledgement is missing.

### Decision and remaining work

The [redacted evidence record](phase-13-2-evidence.json) contains the pilot observations and SHA-256 digests of six local logs. Counts overlap across runs. The web POS passed 672 unit tests. All ten checkout and queue browser tests passed with native pilot flags off and again with the Windows pilot enabled. The commerce, installed-session, multi-terminal and offline-terminal suites passed 62 cases. All four LAN cases passed, including delivery confirmation for both shift histories. The backend type check and package boundary check passed. The phone and storefront fixture refused a database name other than `ezpos_test` before connecting. The Phase 12 verifier still matched all 21 saved captures.

**Production rollout remains on hold.** Keep the existing reader available. The two pre-fix legacy profiles remain isolated. No exceptions were granted. Simulation does not satisfy the three consecutive merchant business closes required for each group. Keep the real-shop pilot, hardware testing and independent-site recovery deferred. Each group still requires its own reconciliation review including outage recovery, assigned responders, support handover and explicit release approval before expansion.

## Phase 13.3 reconciliation

16 December 2026 · [Daily reconciliation report](phase-13-3-reconciliation.md) · Isolated lab

Each fixture kept the same synthetic shop and tills for three successive closing intervals. Each interval ended with every drawer balanced, no unsettled uploads and no unexplained financial or inventory difference. The [report generator](../../scripts/reconcile-phase13.mjs) checks the cumulative totals at **every** close before calculating the activity for each interval. It accepts only the four lab scenarios below. The results cover simulated intervals on one host.

| Group | Recovery exercise and timing boundary | Balance after three closes |
|---|---|---|
| Windows | Suppress the committed sale response twice. Measure from the local SQLite write to receipt recovery across the two builds. Sell normally on the third close. | Three sales, BDT 300 cash, seven units left. |
| Android simulation | Restore the pending SQLite basket, lose the first upload reply and pause new grants. Measure from the first upload through confirmation. Replay the connected payment on each later shift. | Three sales, BDT 300 cash, zero units left. One offline allowance confirmed. |
| Two LAN tills | Stop cloud access before both sales, then stop the shop server. Measure from starting checkout through both acknowledgements after restarting the servers. Verify both shift histories separately before each close passes. | Six sales, BDT 600 cash and seven units assigned to the shop. The two tills share this stock. |
| Web and storefront | Confirm one unpaid delivery and cancel another order. Refund a web sale on the second shift. Measure from refund submission through a failed retry during API downtime and replay on a restarted listener. Sell the returned unit on the third shift. | Four sales, BDT 300 collected, BDT 100 refunded, BDT 200 net cash, BDT 100 still due and zero units left. |

The timing intervals include different operations. They document recovery in these drills. They do not establish field recovery targets. The first LAN stock check incorrectly expected zero cloud reservations. Enrollment assigns the branch stock to the shop and reserves the same quantity centrally. The corrected check compares both copies of the shop budget, cloud reservations, local stock, movements and online orders. The budget fell from 13 to 11, 9 and 7 units. No stock correction was made.

### Reproduce the reconciliation

Use the disposable environment and package paths above. Run each command in its own test process with the [internal pilot prerequisites](#repeat-the-internal-pilot). Give all three captures the same fresh `EZPOS_RECONCILIATION_RUN` value in the form `lab-YYYYMMDD-HHMM`. Use UTF-8, the Windows list reporter and the Node spec reporter. Save stdout and stderr together in a new local folder outside the repository. Stop on a nonzero exit. The reconciliation switch replaces the single-close phone, mixed and LAN summaries with per-close records.

1. For `close133windows.log`, repeat the candidate-first upgrade exercise with both desktop drill switches on. From `pos` run `npm run test:e2e -- windows-upgrade pos-checkout queue-recovery --workers=1 --reporter=list`.
2. For `close133pilot.log`, run `node --import tsx --test --test-force-exit --test-reporter=spec src/test/internalPilot.integration.test.ts` from `ezPosBackend` with the internal pilot flag enabled.
3. For `close133lan.log`, repeat the four-case paired server command above with the default load of 12. Use a fresh disposable cluster. Leave the other cross-mode tests out of this run so the shop opens with the expected inventory.
4. From the repository root run `node --test scripts/reconcile-phase13.test.mjs`, then `node scripts/reconcile-phase13.mjs LAB_DIR RUN_ID`. Review the Markdown before saving it. To compare the original three captures with this report, run `node scripts/reconcile-phase13.mjs --check LAB_DIR lab-20261216-1305`. A new run has different measurements and digests. Keep raw logs and installation profiles private.
5. With the pilot switches off, repeat the web checkout and queue browser cases and the POS unit suite. Stop the lab services and clear the test flags.

### Review before expansion

The web POS passed 672 unit tests. All ten checkout and queue cases passed with the Windows pilot enabled and again with the pilot flags off. The lab required an empty queue at close. If any work remains, preserve the oldest pending timestamp, operation reference and last error privately, identify the owner and reconcile the original request before counting that close. An empty queue has no oldest timestamp.

Keep production and merchant expansion on hold. Physical devices, independent-site validation and the two retired profiles remain outside this run. Each proposed merchant group still needs three consecutive reconciled business closes, including an outage and demonstrated recovery. A duplicate charge, lost accepted sale, cross-business exposure, unsafe stock reset or unexplained difference stops expansion immediately. Preserve the original evidence and investigate before starting a new sequence.
