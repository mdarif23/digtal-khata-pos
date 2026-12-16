# Release candidate checks · 16 December 2026

**Isolated lab only. Production rollout remains on hold.** No merchant enrollment, publishing, production database access or physical equipment tests. Keep the compatible readers and the [retired evidence](legacy-windows-recovery.md#formal-retirement) isolated. Leave the two uncounted synthetic shifts open.

## RC.6 hardening

**Software baseline frozen on 16 December 2026.** The independent workspace record is `docs/multi-terminal/rc6-baseline.json`. Use the [deployment and recovery runbook](rc6-deployment.md) to verify the lab copy. Its source includes local changes beyond the parent Git revision. A separate clean copy passed the backend build, 672 web POS tests and ten browser checks against a new loopback database. No merchant credentials or physical equipment were used.

The [hardware acceptance record](rc6-hardware-acceptance.md) is blank. The [signing procedure](rc6-signing.md) is for a future authorized build. The software freeze grants no signing, field testing or rollout permission.

**Lab only.** Windows packages are unsigned. The Android builds use the lab signing key and temporary TLS trust. This exercise qualifies the tested software paths only. Physical equipment remains deferred and rollout remains on hold.

### Android replacement and storage

An API 36 x86_64 emulator ran the debug-signed lab package against a disposable shop. On the original RC.5 build, the register reserved three baskets, disconnected and saved two BDT 10 cash payments. Every replacement used the same application ID, signing certificate and data directory with no uninstall or data reset. The register stayed offline throughout.

| Installed version | Android version code | Result |
|---|---:|---|
| Original RC.5 | 1 | Two unsynced payments and one unused basket |
| RC.6 | 2 | In-place upgrade preserved all three operation IDs |
| Original RC.5 | 1 | Android refused the lower version code |
| Rebuilt RC.5 | 3 | Rollback preserved all three IDs. The 671 JavaScript sources matched the original RC.5 map. |
| Rebuilt RC.6 | 4 | All IDs preserved. The 672 JavaScript sources matched the first RC.6 map. |

Every offline launch after replacement kept BDT 20 pending and blocked further cash collection. For an in-place rollback, package the compatible previous code with a higher Android version code and the same signing identity. Keep the data directory intact. This exercise only covers these lab builds and their compatible SQLite schema.

After reconnecting, the server requested a 48 s pause on upload and a 23 s pause on acknowledgement. Retries arrived after 59.342 s and 30.373 s respectively, with no early basket requests. The lab dropped a successful upload reply after commit. The original operation key produced the same invoice on replay. Two distinct invoices, payments, drawer entries and inventory movements reconciled. Stock dropped from 30 to 28, the third basket was released, and the shift closed with BDT 20 counted, no variance, no due balance and no pending grants. There were no hardware commands.

The [storage tests](../../ezPosMobile/test/storageFailure.test.mjs) capped a temporary WAL database with SQLite's page limit and forced a real SQLITE_FULL during each of three writes. A failed local sale left the basket ready and budget intact. Failure to store the server receipt left the original payment pending. Failure to save acknowledgement retried only the acknowledgement. After reopening the file, each integrity check passed and each recovery retained exactly one sale. These tests used Node SQLite, without filling a device disk. Android now explains how to check receipts and keep app data when storage fails.

### Desktop dependencies

The desktop project's local npm configuration disables automatic peer installation for NSIS builds. Use npm 11.21.3 and run `npm ci` inside `ezPosDesktop` with its `.npmrc` present. The root and mobile projects retain their own settings. The old Squirrel chain through temp, rimraf and Glob 7 is absent from the desktop lockfile. The [NSIS check](../../ezPosDesktop/scripts/check-nsis.mjs) verifies the reviewed peers and installed Glob versions. It rejected both a reintroduced Squirrel entry and an unreviewed mandatory peer in separate negative tests.

The standard `npm ls --all` still returns ELSPROBLEMS for one intentionally absent peer, electron-builder-squirrel-windows 26.18.0 requested by app-builder-lib 26.18.0. Reassess this exception when changing builders or installer targets. The same 234,488-record OSV snapshot used for RC.5 returned zero matches for the three npm lockfiles and the 261 installed desktop packages. This is a snapshot of npm dependencies only.

### Shared stock and checkout recovery

The [internal pilot test](../../ezPosBackend/src/test/internalPilot.integration.test.ts) runs with `EZPOS_INTERNAL_PILOT=1` in the existing loopback integration fixture. A synthetic shop started with four units. A previously authorized Android payment uploaded concurrently with Windows and web cash sales. Replaying all three operations kept the same three receipts. All three registers then attempted to sell the last unit. Exactly one succeeded. The stock validator can report exhausted stock as HTTP 404, so the test also requires an explicit insufficient-stock message. Four invoices totaled BDT 400. Four units moved, none remained and all three shifts balanced.

This was an authenticated API race. The Android emulator, Windows Electron and web browser exercises ran separately. In the first Windows run, both cases timed out while the Android build and emulator startup were running. Both passed on a repeat with unchanged test limits after the build finished. The repeat included 20 replacement checkouts, a fresh launch and RC.5 to RC.6 upgrade, rollback and restoration with three balanced closes. All 73 extracted files matched and the archive contained 375 offline assets.

Backend, mobile and desktop type checks passed. All three enabled internal pilot cases passed and the shared-stock race passed three additional runs. The mobile suite passed 54 tests, desktop passed 13 and the web POS passed 672 tests plus ten checkout and queue browser cases with native enrollment disabled. Both retired profiles' original backups, sealed copies and receipt evidence matched before and after the exercise.

| Lab artifact | SHA-256 |
|---|---|
| Windows NSIS 0.9.1-rc.6 | `7a715574fd86fe84e1d0d235101e6ea5e892a9a8305d0ad3b93f9a2c86d3c846` |
| Extracted app.asar | `9e054c2d67b21bd9fa17c81f424a8804d06b4236e87ee963310a5ffd29c618d6` |
| Android RC.6 code 2 | `8cf8df6b9780817843f415a9e211c3dde99a219637526145c1a3c31f0e17cb9b` |
| Android RC.5 rollback code 3 | `d4ab254b586ecc8fd10b8093babdd18695fc6346338aa7c9794db3ed2ce990f2` |
| Android RC.6 recovery code 4 | `5fb25b1fe3c69c627b34d1455cbe23c90b3afdadeb68e1745353ee14f8f1082f` |

## RC.5 software qualification

**Isolated lab only.** The Windows installer is unsigned. Android RC.5 uses a debug signing key and a temporary lab certificate. Production rollout and field equipment tests remain deferred. This run used synthetic data and disposable loopback services. Neither retired Windows profile participated.

### Android RC.5 offline checkout and recovery

The [Android client](../../ezPosMobile/src/platform/client.ts) previously treated HTTP 429 like a lost connection. Both the 15-second timer and manual sync could retry too early. The [retry deadline](../../ezPosMobile/src/platform/syncThrottle.ts) now persists in SQLite for the assigned register and cashier. It covers basket reservation, recovery, upload and acknowledgement, including unused returns. It accepts seconds or an HTTP date, defaults to 60 seconds for missing, invalid or elapsed values and caps the delay at 24 hours. The device wall clock schedules retries. It grants no new permission to take cash.

The emulator ran the release build of `com.ezpos.mobile.pilot.lab` version `0.10.0-rc.5` on API 36, x86_64. Only the disposable build used the lab ID, version suffix, local TLS trust and Foojay resolver 1.0.0. The APK passed v2 signature verification. Its SHA-256 is `ac7e43e0bb9825a69047fe4b479cd18384e386b680673aeba9e9a889265a1105`. The package check inspected 671 Android source entries and 375 Windows offline assets. Do not distribute the APK.

| Lab step | Observed outcome |
|---|---|
| Reserve three BDT 10 baskets, disable connectivity and collect exact cash twice | Two payments saved locally, one unused basket and no server sales |
| Reboot the emulator while disconnected | All three keys and BDT 20 pending restored in 23.972 s. New cash collection was blocked until verification. |
| Reconnect and return HTTP 429 with a 48 s delay on upload | Manual sync, the timer and an app restart respected the pause. The first retry arrived after 55.478 s. |
| Drop the successful upload reply after commit | One sale, payment and stock movement existed on the server. Replay reused the original key and invoice. |
| Return HTTP 429 with an HTTP date 23 s ahead on acknowledgement | The saved invoice remained visible. The next request acknowledged it after 29.902 s. Neither throttle window saw an early basket request. |
| Return the unused basket and close the register | Two confirmed grants and one release. Two invoices, two cash payments and two stock movements. Stock fell from 30 to 28 with zero reserved. Expected and counted cash were BDT 20 with zero difference and zero due. No hardware commands. |
| Restart the app and press Sync now again | Both original invoices remained confirmed, the queue was empty and the database reconciliation was unchanged. |

The mobile type check and 51 tests passed, including [SQLite reopen and throttle tests](../../ezPosMobile/test/syncThrottle.test.mjs). All 672 web POS tests and ten browser checkout and queue cases passed with native enrollment disabled. These results cover one simulated register and injected server faults. Physical device behavior, field networking and merchant signing remain unverified.

### Synchronization and recovery

The [shop client](../../ezPosBackend/src/sync/sync.agent.ts) now observes a shared retry window across its sync requests when the cloud responds with HTTP 429. A missing or invalid retry header defaults to a minute. The cooldown is in memory and resets on process restart. Durable delivery records keep their own retry schedule. The terminal quota, stock gates, credential expiry and offline allowances are unchanged.

The cloud advertises support during bootstrap. The shop then groups up to 20 unused cash releases in one [transaction](../../ezPosBackend/src/sync/cash.ts). Each release still requires its original receipt, actor, grant and assignment. Refunds, exchanges and voids continue individually. A missing or ambiguous batch response leaves the entire group pending. A definitive rejection is checked individually so one conflict does not hold unrelated releases. An older cloud that omits the capability receives individual requests.

| Paired-server measure | RC.4 repeat | RC.5 |
|---|---:|---:|
| Disconnected checkouts before the last-unit race | 2,000 | 2,000 |
| Checkout p95 | 63 ms | 41 ms |
| Time until 2,001 receipts synchronized after restart | 126.631 s | 83.068 s |
| Cash holds remaining at that measurement | 601 | 701 |
| Additional time to confirm outstanding holds | 179.408 s | 22.554 s |

All 31 paired-server cases passed. The timing comparison represents one run of each version, with different background workloads. Both RC.5 databases retained 2,001 distinct invoices and keys totaling BDT 200,100 with zero due. All 1,008 cash outcomes matched by category, including 1,004 releases. All 2,059 shift events were confirmed. The later revocation case deliberately removed one local sync timestamp. That invoice appeared once in each database and once in the restored shop copy.

- The separate 30,000-event queue run passed all 15 cases. The queue drained in 126.178 seconds. It recovered three lost replies, survived throttling during full replay and completed 100 checkouts with a p95 of 45 ms.
- The [network interruption test](../../ezPosBackend/src/test/shopLink.ts) withheld a committed sale response, stopped the worker and let another sale proceed during disconnection. On reconnection the relay requested a seven-second pause. The next request arrived after 9.008 seconds. The original lease expired on the normal clock and all three sales reconciled in 123.884 seconds from the lost reply, including a fresh checkout. All eight cases passed.
- A fresh run with the S12 catalog interruption enabled passed all nine cases. The shop resumed at page 1 after the original page 0, reconciled 204 aliases and retained one sold serial and one in stock. On the subsequent network interruption the first request arrived after 9.022 seconds. The three sales reconciled in 126.330 seconds with nothing pending.
- The encrypted restore rehearsal compared selected fields against each source and verified that both quarantined targets refused writes. The shop restored and verified 2,014 sales in 3.852 seconds. The separate cloud test database restored and verified 352 sales in 6.629 seconds. Both had zero pending deliveries. Recovery review detected the fixture's intentional BDT 1 shortage and the single cleared sync timestamp.
- All 26 targeted sync cases passed, including atomic rollback, a lost batch response, rejection of a changed replay and recovery from a truncated confirmation. The separate backend test run reported 403 passed, nine skipped. TypeScript, 17 shared tests, 13 desktop tests, 672 web tests, ten browser checkout and queue cases, and the 187,501-grant allowance smoke test passed. Suite counts overlap.

### Packaging

The [Glob advisory](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) remains open on the ordinary desktop lockfile through Squirrel. The RC.5 NSIS build excludes that path. A local scan of the 261 installed desktop packaging dependencies found zero matches against the same 234,488-record OSV export used for RC.4. The full three-lockfile scan still found one moderate match. This is a scoped npm check and does not cover native libraries or signing.

In a disposable copy with root dependencies installed, run `npm ci --omit=peer` in `ezPosDesktop` and use `npm run installer:rc -- --config.extraMetadata.version=0.9.1-rc.5`. Use npm 11.21.3 for the lab setup. Keep the ordinary install for development. The [preflight](../../ezPosDesktop/scripts/check-nsis.mjs) checks installed dependencies before packaging and refuses Squirrel, vulnerable Glob versions and brace-containing build or temporary paths. Negative fixtures verified all three refusals. Both Windows browser tests passed, covering replacement, fresh launch, upgrade from RC.4, rollback and restoration. All 73 extracted files matched the unpacked build. The archive contained all 375 offline assets.

| Windows lab artifact | SHA-256 |
|---|---|
| NSIS installer 0.9.1-rc.5 | `d94d2f6753cd8742a6c4712e51c4bfd897b2249869d5263cd56b5b14520c32bb` |
| Extracted app.asar | `2945d6767ef9b600c981acf27378474f31e1b154aaa379ac4bd525756f1fcd8c` |

## RC.4 extended endurance and compatibility

The RC.4 run used new loopback PostgreSQL clusters, synthetic shops, mock payments and an API 36 emulator. Only test code and build dependencies changed. The physical checklist, merchant signing and production rollout are still on hold. Do not distribute these lab packages.

| Lab artifact | SHA-256 |
|---|---|
| Windows NSIS installer 0.9.1-rc.4, unsigned | `09447832b0e1efabeb68239be72c381f176346f66b37023c757d1bd450cce271` |
| Extracted Windows app.asar | `2a7ba6cb5b360f8f91798415a1d48eeb2edc9b8f418916e749110d2e4d21840c` |
| Android 0.10.0 lab APK, x86-64, debug key, v2 signature verified | `67ca40f111b32f245dbec1bea14a1af817b2a76c25b46e7879c6e86231837cb2` |

### Dependency compatibility

Use a fresh checkout with npm 11.21.3 for the verification. Run `npm ci` and `npm ls --all` separately at the root, in `ezPosDesktop` and in `ezPosMobile`. The full trees passed on Node 22.24.0 and 26.13.0. npm 11.21.3 recognizes the esbuild and Minimatch overrides that npm 11.7 flagged in RC.3. The upstream ranges still differ. The lab used a local npm install and left the system version alone.

- Android now resolves Glob 14.0.6 for React Native and codegen. The launcher and test-exclude overrides remove the other two Glob 7 paths. [Tooling tests](../../ezPosMobile/test/expo-tooling.test.mjs) exercise native schema discovery, Android file selection, coverage exclusions, the Edge fallback import and Expo validation. Recheck these cross-major overrides with future Expo and React Native upgrades.
- Windows packaging now uses Electron ASAR 4.3.4 with Glob 14.0.9. ASAR 4 requires Node 22.12 or newer. The ordinary install still includes Squirrel through a required peer of app-builder-lib. Squirrel pulls in electron-winstaller, temp, rimraf and Glob 7.2.3.
- Against the same 234,488-record snapshot, [the moderate Glob advisory](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) matched **one locked location**, down from five in RC.3. No Android or root lockfile matches remained. Keep using trusted, brace-free paths. Check the native packages again with [the artifact checker](../../scripts/check-rc-artifacts.mjs) on every build.
- A separate disposable `npm ci --omit=peer` desktop install removed the Squirrel path. This is specific to the NSIS experiment. npm reports the missing Squirrel peer on that reduced installation. Keep the standard install for development and full dependency checks. Both builds produced identical app.asar hashes. All 73 files extracted from the reduced installer matched its unpacked build. All 375 offline assets were present. The matching Android source map had 670 paths, with no Glob, Minimatch, Zod or esbuild modules.

### Offline endurance

The [HTTP queue drill](../../ezPosBackend/src/test/lanSync.integration.test.ts) now accepts `EZPOS_QUEUE_DRILL=30000`. Three runs on one growing database used different synthetic businesses. Each run lost a reply after the first cloud commit and lost two more replies deep in the queue. After lease expiry, each replacement sender reclaimed the original page in sequence. The stale sender could not settle it. Each run used 100 checkouts in waves of 34, 33 and 33. The test also replayed every event and compared the receipts.

| Run | Events | Drain | First, middle and late replay | Checkout p95 | Cases passed |
|---|---:|---:|---|---:|---:|
| 1 | 30,000 | 119.402 s | 62, 206, 284 ms | 43 ms | 14/14 |
| 2 | 30,000 | 195.985 s | 583, 227, 443 ms | 46 ms | 14/14 |
| 3 | 30,000 | 171.410 s | 119, 464, 380 ms | 70 ms | 14/14 |

The first replay timing covers receipt recovery before the malformed acknowledgement check. The later two include settlement. The final SQL join matched 90,000 acknowledged events to 90,000 distinct customer rows with identical sender and receiver receipts. Separate runs shared the host with other workloads, so their timings are unsuitable for estimating a throughput trend.

### Paired-server recovery

The first run at `EZPOS_STAGE_LOAD=2000` passed 27 of 31 cases. Both servers had all 2,001 receipts including the last-unit race winner. Nine cash outcomes still awaited confirmation when the fixed 180-second test deadline expired. Two subsequent access checks received HTTP 503 and the revocation check timed out. Keep the first run for diagnosis. It is excluded from the passing results.

The [paired-server test](../../ezPosBackend/src/test/crossMode.integration.test.ts) now bases the wait on outstanding holds, reserving one minute for a partially used window and one minute per 200 holds, with a minimum of three minutes. It fails after two minutes without progress. The terminal shares 240 requests per minute across streams. The application rate limit, recovery mode and the requirement for zero unconfirmed holds are unchanged.

The repeat on a fresh cluster passed **31 of 31**. Two counters made 2,000 sales in 50.027 seconds with p95 of 63 ms. One counter won the last unit, bringing the total to 2,001. After the forced stop, all receipts synchronized in 126.631 seconds. The remaining 601 cash holds settled in 179.408 seconds out of a 300-second budget. That interval came close to the original 180-second deadline. Return settlement remains sensitive to the timing of rate limits.

Both databases retained 2,001 unique invoice numbers and 2,001 unique checkout keys totaling BDT 200,100 with zero due. All 1,008 cash holds and 2,059 shift events had confirmations. The later revocation test deliberately cleared one local sync timestamp to verify queue retention after access was revoked. That synthetic row remains marked pending on the stopped lab server. Its receipt exists on both servers. No retired profile was used in these tests.

### Web POS

All 672 web tests and 10 browser checkout and recovery cases passed. Browser coverage used the compiled POS and API with native enrollment off. The offline allowance smoke test checked 187,501 grants, interrupted downloads, recovery and handover.

The five-minute mixed-traffic test made 2,379 checkouts with no unsuccessful checkout responses. Median response time was 30 ms and p95 was 52 ms. With 6,000 seeded sales, the final database contained 8,379 sales and 8,379 invoices. All 2,379 new keys had matching payments totaling BDT 237,900. Stock fell from 5,000 to 2,621. The workload ran alongside synchronization tests on separate synthetic shops. These timings describe this lab run only.

Node 22 passed 17 shared, 12 desktop and 49 Android tests. The separate backend run with integration mode disabled reported 400 passed, nine skipped and zero failures. The paired servers and HTTP queue tests below used integration mode.

### Native recovery

The RC.3 to RC.4 Windows replacement, fresh launch, upgrade, rollback and restored-profile tests used disposable profiles. Twenty checkouts had p95 of 587 ms. Reconciliation took 1.794 seconds and replacement 12.365 seconds. The rollback sequence preserved the queued request and closed three shifts with nothing pending.

For the [Android cold-launch test](../../ezPosMobile/test/offline-cold-launch.mjs), reserve three baskets on a zero-cash shift. Disconnect, save two BDT 10 payments, show all three baskets, and set `EZPOS_QA_PENDING=2` and `EZPOS_QA_REBOOT=1`. The default still uses one paid basket and one unused basket. Use only the disposable lab app and emulator described in the [Phase 12 instructions](phase-12-recovery-and-limits.md).

The guest reboot took 25.246 seconds through visible recovery. Both payments and the unused basket retained their original operation IDs. Taking more cash stayed blocked until revalidation. Automatic reconnection and two extra sync attempts produced two invoices, two cash payments and two stock movements. The remaining reservation was returned unused. Stock ended at 28 of 30, zero reserved. The register closed at BDT 20 with zero variance. There were no hardware commands.

## RC.3 hardening

**Lab only, 16 December 2026.** The unsigned Windows installer and debug-signed x86-64 Android APK are test artifacts. The emulator APK uses the lab application ID and a disposable HTTPS certificate limited to the emulator host alias. Keep both builds out of distribution. Physical devices, power interruption, peripherals, signing and merchant rollout remain deferred.

| Lab artifact | SHA-256 |
|---|---|
| Windows installer 0.9.1-rc.3 | `ee4694f7e55d60187b9640738362d9fce485da6bf1ae5a919abac35f683109d1` |
| Extracted Windows app.asar | `09dd1bfa974e11fe4648d01e07e30c93e18ced954bff337e0b1101380a668b14` |
| Android 0.10.0 lab APK, v2 signature verified | `eb695218008f4d43c183e5778788c951d381e0ef86133fa622b98a1c6e9cde48` |

### Advisory review and package contents

Rescanning the three locked trees against the same 234,488-record OSV snapshot as RC.2 reduced six distinct matches to **one moderate, zero high or critical**. This comparison covers npm versions in these lockfiles only. It does not establish the safety of native code, build services or other applications.

- The backend's older esbuild now resolves to 0.28.2. A clean locked installation, a repeat lock resolution, a TypeScript transform through the legacy loader, Drizzle's migration check and the compiled API passed. npm 11.7 `ls` still reports `ELSPROBLEMS` for esbuild under `@esbuild-kit/core-utils` and the existing Minimatch override under `readdir-glob`. Their upstream ranges exclude the installed versions. Recheck these overrides on each tooling upgrade.
- Windows packaging uses Minimatch 11.0.12 for the affected 9.x and 10.x requests. Android tooling uses Glob 14.0.6 for 13.x requests, Minimatch 11.0.12 for Expo fingerprinting and Zod 4.6.7 for Expo CLI. These are cross-major overrides. [The CLI test](../../ezPosMobile/test/expo-tooling.test.mjs) checks command schemas, argument types, unknown properties and output validation. Android prebuild and the embedded release bundle passed.
- [GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) remains open for Glob 7.2.3 in one desktop and four mobile dependency locations. Electron ASAR uses the callback API. A blanket replacement with Glob 14 breaks that contract. Use trusted, brace-free build paths and explicit artifact checks while awaiting compatible upstream changes. The advisory concerns exclusions under paths containing braces. A version match alone does not demonstrate exposure.

With locked desktop dependencies installed, run `node scripts/check-rc-artifacts.mjs <extracted-app.asar> <index.android.bundle.map>` from the repository root. Supply the map from the exact APK build. [The check](../../scripts/check-rc-artifacts.mjs) matched the expected archive contents and 375 offline assets. None of the four reviewed package names occurred in the 670 Android JavaScript source paths. Negative fixtures with an extra Windows file and a Glob source in the map were both rejected. The map check does not inspect native libraries.

### Offline endurance

All 31 paired-server tests passed on disposable databases with `EZPOS_STAGE_LOAD=1000`. Two counters completed 1,000 disconnected sales in 36.161 seconds with p95 of 95 ms. Only one counter won the final unit. After forced interruption the 1,001 receipts synchronized in 66.133 seconds. Receipt equality, cash holds and shift delivery were checked separately.

Three consecutive runs of `lanSync.integration.test.ts` with `EZPOS_QUEUE_DRILL=10000` passed all 14 cases each. Each run used 10,000 customer events with loss, reordering, duplicates and expired leases, plus 100 concurrent checkouts. The counts below describe separate queues, not a single 30,000-sale outage.

| Run | Queue drain | First batch replay after interruption | Checkout p95 |
|---|---:|---:|---:|
| 1 | 70.289 s | 164 ms | 90 ms |
| 2 | 85.316 s | 292 ms | 42 ms |
| 3 | 39.833 s | 71 ms | 30 ms |

### Checkout and recovery

The API 36 emulator used the [standalone recovery procedure](phase-12-recovery-and-limits.md). Each offline shift started with two reservations. One BDT 10 payment was saved with no usable network route. Force-stop recovery took 3.906 seconds. A second shift with fresh reservations survived a full guest reboot in 31.685 seconds. Both checks preserved both original operation IDs and blocked new cash until revalidation. An initial attempt to reuse the already unverified basket for the reboot was rejected by the test's precondition. No guard was disabled.

Both saved payments uploaded on reconnect. Repeated sync on the first shift produced no extra invoice. Both unused reservations were released. A third shift made a connected sale. PostgreSQL showed three unique invoices, one BDT 10 cash payment and one stock movement each. Stock fell from 30 to 27, zero reserved. All three shifts closed with zero variance and no hardware commands.

The packaged Windows replacement and RC.2 to RC.3 upgrade, rollback and restore tests passed. All 73 extracted files matched the unpacked build. The web POS passed 672 tests and 10 compiled browser cases with native enrollment disabled, including lost cash and card replies and queue recovery. The allowance smoke test covered 187,501 grants. Shared checks passed 17 tests, desktop 12 and mobile 47. All services used disposable data. The two retired profiles and their original evidence remain separate.

## Windows RC.2 follow-up

The second lab installer is **0.9.1-rc.2**. Its SHA-256 is `0157350000d5d3686a553324a070130ee37d4ae7c8f384c0da3b1aceea9aac36`. The packaged app.asar is `03a13a84f280556c3e166a0b0aa3c2e7fc3ce3a9a86da6b46d26ac923b896184`. All 73 extracted files matched the unpacked build and the archive contained all 375 offline assets. Signing remains disabled. The Android APK is unchanged.

### Dependency review

The [OSV npm export](https://google.github.io/osv.dev/data/) dated 16 December 2026 at 05:48:27 UTC had SHA-256 `6524065e350968855a03f82f778c5d73bf4d0c8dacb7451779ddcaf6a097b11a`. Local comparison checked the three lockfiles against 234,488 records using npm package names, explicit versions and affected ranges. Withdrawn records were excluded. Counts below are distinct OSV IDs across all three lockfiles. A matching version indicates a review item. Reachability depends on the code and the environment.

| Scan | Critical | High | Moderate | Low |
|---|---:|---:|---:|---:|
| RC.1 lockfiles | 5 | 36 | 15 | 1 |
| RC.2 lockfiles | 0 | 1 | 5 | 0 |

The web workspace now uses Vitest 4.1.12, Vite 7.3.8 and jsdom 27.4.0. Desktop packaging uses electron-builder 26.18.0 and esbuild 0.28.2. The desktop overrides select tar 8.1.9 and semver 7.8.6 for the affected packaging dependencies. The tar major version is outside the packager's declared range. Recheck packaging before removing the override. Use a fresh locked installation at the root and in the desktop project to reproduce the candidate.

| Remaining review | Evidence and next decision |
|---|---|
| [Zod](https://osv.dev/vulnerability/GHSA-mrhx-c7xc-m3w5) · high | Expo CLI 55.0.37 depends on Zod 3.25.76. The advisory fix is on the incompatible 4.x line. Review an Expo upgrade separately. |
| [Glob](https://osv.dev/vulnerability/GHSA-c6wh-w8c3-cv3g) and [Glob 13](https://osv.dev/vulnerability/GHSA-qxr8-q827-836c) · moderate | Transitive desktop and mobile tooling. Review compatible upstream updates before distributing. |
| [Minimatch escaping](https://osv.dev/vulnerability/GHSA-c859-jr93-m5j4) and [pattern expansion](https://osv.dev/vulnerability/GHSA-g3hv-75wg-m249) · moderate | Desktop and mobile dependency trees. Avoid forced major replacements without build and packaging checks. |
| [esbuild](https://osv.dev/vulnerability/GHSA-67mh-4wv8-2f99) · moderate | The older copy is under the backend Drizzle development tooling. Keep its development server off the network. |

None of Zod, Glob or Minimatch appeared in the Android release source map's 670 source paths. That check covers bundled JavaScript only. This npm scan does not cover native libraries, Gradle, OS components or signing infrastructure.

### Process isolation and recovery

The earlier emulator shutdown log identified the same numeric PID as the later PostgreSQL worker exit. The launcher reported a 20-second shutdown wait. The worker exited at 14:18:27 local time, about 19 seconds after shutdown was requested. PID reuse is a plausible explanation. There is no event attributing the exit to a specific process. The recovered cluster shut down cleanly and an offline PostgreSQL checksum scan of 34,026 blocks across 19,865 files found zero bad checksums.

On Windows, let the emulator launcher and guest both exit before starting another test service. The paired drill now starts Node with the tsx loader in the server process and stops only its own child. It no longer kills a process group, looks up a process by numeric PID or kills a listener by port. The full paired rerun passed 31 cases with 100 competing offline sales and the final unit race. All 101 receipts reconciled after restart. The reported drain was 4.302 seconds in test mode.

### RC.2 validation

- The 31-case paired run used the revised shutdown logic and the original lab dependencies. After the dependency changes, the API build, POS type checks, package boundaries, 672 POS tests, 38 tooling and shared tests, 16 LAN and guard tests and 12 desktop tests passed. The built web checkout and recovery suite passed all ten cases with the Windows pilot disabled. The merchant preview passed five tests covering the last item, catalog access, barcode lookup, public receipt display and a 10,000-product workload.
- Playwright can expose a launcher as its child process. The initial PID comparison stopped both Windows drills. Each of the two new synthetic fixtures retained one sent operation, independently matched read-only to one paid BDT 100 server receipt. Keep those scratch runs isolated and never submit them again. They are separate from the two formally retired profiles. Neither stopped run is counted as a pass.
- The revised interruption helper makes the disposable main process stop itself after a real server response. The replacement drill passed 20 subsequent checkouts at 578 ms p95. Candidate-first upgrade and rollback against RC.1 completed three simulated closes with zero pending payments. Only the executable extracted from the installer was used as the candidate.
- The established 0.9.0 reader also upgraded to RC.2, rolled back and returned to RC.2 with three closes and no pending payments. All ten web checkout and recovery cases passed alongside this drill with the native pilot enabled.
- No designated disposable Windows guest or Windows Sandbox was available. Do not run the installer on the host or use another person's virtual machine. Clean Windows installation, upgrade through the wizard, protocol registration, uninstall and profile preservation through uninstall remain unverified.

## Original RC.1 packages

| Artifact | SHA-256 | Scope |
|---|---|---|
| Windows NSIS installer | `b275c3442779d6ee16ac0822004d24ba029263a19e96e0ccc87dc1950608efbd` | Unsigned x64, lab version override 0.9.1-rc.1 |
| Windows app.asar | `2bdb5d828be373cf9b4aedbd455e231fe48432589472672a48d1e17a6adce449` | Same archive in the extracted installer and the tested unpacked build |
| Android APK | `346cb91fbe121cc7b7872d11607bd80c68a9f3786c8e8155436d53197414e3d5` | 0.10.0 x86_64 release variant, debug key, v2 signature verified |

The source came from a working directory with uncommitted changes. The hashes identify these specific lab builds. Keep binaries and raw logs outside version control. The Windows version override affects only the lab package. Do not distribute either build.

### Windows

The [journal](../../ezPosDesktop/src/main/journal.ts) now refuses to create a new database when a vault or orphaned SQLite sidecar survives. Missing vaults block re-pairing if any cached work, grants, operations or receipts exist. Fresh empty profiles can still start. The on-disk format stays at version 1. All 12 desktop tests passed, including missing and truncated database cases.

All 73 files extracted from the installer matched the unpacked build byte for byte. The archive contained all 375 assets in the offline list and used the local API path. The [upgrade and rollback drill](phase-13-pilot.md#repeat-in-the-isolated-lab) passed in both directions with the earlier 0.9.0 reader whose archive begins `4f350dc0e2a7`. Each run finished three simulated closes with BDT 300 collected, seven of ten units left and no pending payments. Neither run used a retired profile. The installer wizard, OS registration and uninstall still need a disposable Windows VM.

### Android

The [app configuration](../../ezPosMobile/app.json) blocks overlay and shared storage access in addition to microphone access. The APK permission dump confirmed those exclusions and retained camera access. All 46 mobile tests passed. A fresh API 36 emulator installed the APK and reached the sign-in screen twice in airplane mode, including after a forced stop. This APK used the emulator host alias on port 15482. No authenticated checkout was attempted on this APK. The separate installed-session suite exercised offline payments and SQLite recovery.

## Software checks

- Clean offline installs from all three lockfiles succeeded. The web and API builds, TypeScript checks and package boundaries passed. All 1,960 registry entries across the three lockfiles used the npm registry and SHA-512 integrity values. There were 21 deprecation annotations, including transitive tools. Offline audit results cannot establish current advisory coverage. Review current advisories before signing.
- All 672 web POS unit tests passed. Ten browser tests passed on the built POS with native enrollment off and the same ten passed on the development POS with the Windows pilot enabled. The IndexedDB smoke test covered 187,501 grants, interrupted refresh, atomic debits and handover.
- All four single-API concurrency cases passed three times, including two cashiers competing for the last item. The fifth case requires two API processes. All three repetitions passed separately in that configuration, including duplicate requests, the last-unit race and 40 simultaneous ledger checkouts per run.
- The backend run without integration mode reported 398 passes and nine skips. All 58 shared, tooling and local-server tests passed with OpenSSL available. Two further tests covered the paired-server preflight.
- All 15 installed-device integration tests and three internal pilot scenarios passed on a newly migrated cluster with the optional test schemas. The live SQLite backup check copied 28,672 bytes and passed validation in 15 ms.
- All 14 LAN sync tests passed. The 10,000-event exercise simulated loss, duplicate delivery, reordering and expired leases. The queue drained in 58.003 seconds. The 100 concurrent checkout samples had a p95 of 50 ms. These timings describe this lab run only.
- All 31 paired-server tests passed. With the simulated cloud offline, two counters accepted 100 checkouts at 51 ms p95. One further sale won the last-unit race. After a forced stop and restart, all 101 receipts matched on the shop and cloud. The backlog confirmed in 15.65 seconds with zero unsynced sales in that set at that point.

### Recovery rehearsal

The shop restore and verification took 2.450 seconds for 114 sales, 114 payments and three refunds. The separate web test database restore and verification took 3.302 seconds for 136 sales and 130 payments. These were different source datasets. Both restores matched their respective source snapshots, rejected a test write, defaulted to read-only and had zero active refresh tokens or retained station or bridge secrets. These local timings exclude site recovery. The rehearsal used disposable encryption keys.

The shop review correctly flagged the deliberately counted BDT 129 against BDT 130 expected and the missing sync timestamp injected after revoking the server. A read-only comparison of the original shop, its restored copy and the paired cloud verified the variance sign-off and 101 matching unique receipt identities and digests. Each checkout had one BDT 100 payment. No data correction or cutover was performed.

## Reproduction and limits

Use a restricted scratch directory, a fresh source copy without local environment files, empty loopback PostgreSQL 18 clusters and synthetic businesses. Use mock payments, disable scheduled jobs and backup reporting, and keep production secrets out of the test shell. Run `npm ci --offline` from the root, desktop and mobile directories with the prepared cache. Run the normal workspace build and the desktop and mobile checks and tests.

For Windows, run the desktop build followed by `electron-builder --win nsis --x64 --publish never --config.extraMetadata.version=0.9.1-rc.1` in the scratch copy. For Android follow the [Android rehearsal](phase-12-recovery-and-limits.md) with Expo prebuild and Gradle 9 offline. The disposable React Native plugin copy used Foojay resolver 1.0.0 in place of 0.5.0. The shipping dependency files were unchanged. No temporary certificate trust was added to this APK.

Use the [paired and recovery procedures](phase-12-recovery-and-limits.md#reproduce-in-an-isolated-lab). Keep ports 3100, 3200 and 3201 free. The paired test recreates its three stage databases. Supply a dedicated loopback `ezpos_test` URL with an explicit port and no URL parameters. The updated preflight refuses unrelated targets or occupied ports. It no longer kills other listeners or disconnects existing stage clients.

Early API runs used the server's default wildcard HTTP listener. All requests in the drill targeted local origins. The integration HTTP server now binds to 127.0.0.1 when `INTEGRATION_TESTS=1`. On restart the shop, cloud and browser-test APIs all showed loopback listeners. This change leaves the normal web server and configured HTTPS shop endpoint unchanged.

The full paired run was already underway when the preflight changed. A separate six-case paired run verified the new preflight, enrollment, restart, stock checks and synchronization. The final loopback browser run passed ten web cases and the candidate-first Windows drill using the executable extracted from the installer.

The clean-database investigation exposed two test dependencies. Direct sample sales used the global invoice default and collided with the first real checkout number. The installed and pilot suites also assumed another suite had seeded the trial plan. The fixtures now use distinct sample invoices and insert a missing trial plan without replacing an existing plan. Application invoice numbering and subscriptions were unchanged. The device test server waits for its loopback listener before reading the port.

One intermediate test run was interrupted when a PostgreSQL worker exited unexpectedly. The cluster completed automatic recovery. The cause was not established. The passing device and pilot results came from a newly created database after that interruption. Preserve the failure logs for comparison if it recurs.

## Release decision

Keep physical equipment checks, independent-site recovery and production rollout deferred. Require signed builds, clean-machine installation and uninstall, device and peripheral checks, trained responders, merchant consent, and the [field and expansion gates](phase-13-handover.md#open-release-gates). Lab closes do not satisfy the real merchant close requirement.
