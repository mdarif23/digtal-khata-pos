# ezPos • Reliability and deployment report

15 December 2026 · Steps 10.1–10.8 and 11–17

## Release decision

Use this build for a supervised, isolated branch rehearsal. Physical checkout, off-site disaster recovery and business sign-off remain open. No live service, customer database, hardware command or alert receiver was used. The changes build on the previously uncommitted store work through [Step 09](STEP_09_TEAM_REPORT.md), including migrations 0242–0254. No new database migration is required for Steps 10–17.

## Step 10

| Area | Implementation and verification |
| --- | --- |
| 10.1 • Concurrent transactions | The [integration suite](../../apps/api/src/test/crossMode.integration.test.ts) creates two station registrations, two drawers and distinct cashier and owner accounts. It races reservations against one supplier bill, checks a manager decision from the other counter, rejects completion away from the original counter, and runs simultaneous sales until the last stock unit has a single winner. |
| 10.2 • Interrupted work | Abruptly stop the store API after manager approval and before cash moves. Verify no movement exists before restart. Submit the original event twice and verify one commit and one replay. A separate abrupt API stop follows committed offline checkouts. These are process interruptions with PostgreSQL still running. |
| 10.3 • Extended outage | Disconnect the cloud, accept cash against the local allocation, stop the store API, age only the isolated store verification to 25 hours and restart. The store refuses new writes with HTTP 503, keeps the original receipts and drains the queues after re-verification. The accelerated check does not measure 25 hours of continuous operation. |
| 10.4 • Time and subscription | [Verification windows](../../apps/api/src/store/verificationWindow.ts) compare wall time with elapsed time and the authenticated cloud timestamp. A jump beyond two minutes blocks operation until verified again. Tests cover both directions, the earlier of credential expiry and 24 hours, the eight-hour cap, local midnight, renewal bounds and expired trials. A real trial period is temporarily expired in the test database. Renewal is refused, then succeeds when restored. |
| 10.5 • Employee permissions | A role changes while the cloud API is stopped. The last verified permissions remain available locally during that interval. On reconnect the test checks removal, session invalidation and refusal of another login. Operators must communicate an urgent revocation directly to an offline branch. |
| 10.6 • Lost acknowledgements | The agent requests at most 20 outstanding work receipts by ID in a read-only lookup scoped to the authenticated business, location and generation. Only the same event, action, recomputed proof and consistent posting can clear review. The integration test simulates loss at the retry ceiling and checks unchanged movement, journal and decision counts. No remote answer means the item remains in review. |
| 10.7 • Replacement evidence | Version 2 of the backup evidence additionally covers register sessions, inventory batches, serial numbers, browser stock allocations, delivery mode and drawer observations. The isolated restore compares 38 tables at schema 0254. Legacy evidence can still be compared in its original scope. Generate a fresh backup before new maintenance. |
| 10.8 • Performance | Set `EZPOS_STAGE_LOAD` to 2–2,000 synthetic sales. Two independent API clients each send one request at a time. The test measures response latency, compares receipt origin, commercial digest, operator, counter, shift and total and checks that each drawer balances. It waits for both shift history and return holds in addition to sale confirmations. |

## Steps 11–17

### 11 • Hardware and printing

The [bridge](../../apps/hardware-bridge/src/services/commandLoop.ts) periodically rediscovers the assigned Windows queue. A bounded background query reads Windows driver status. The status report omits printer names. The diagnostic command gives local guidance for paper, jam, offline and attention states. No command probes the drawer. A visible queue and spooler acceptance are not physical confirmation. Network printers without status feedback remain unknown.

The [POS print queue](../../apps/web-pos/src/hardware/receiptQueue.ts) serializes automatic receipts in the current page. It retains up to 512 hashed attempts in browser storage and uses a browser lock for competing tabs where supported. Blocked storage falls back to page memory. A recorded attempt suppresses a repeated automatic job even if the browser closes before paper comes out. Check physical output and request a copy manually. Short or unsuccessful USB transfers are treated as uncertain. A missing USB device can still use the browser print path. Bangla continues through Unicode browser rendering. Independent PCs require their own printer selection. The bridge does not become a system-wide receipt spooler.

### 12 • Store health

The [store health panel](../../apps/web-pos/src/features/hardware/components/StoreHealth.tsx) appears in Hardware for store users with reporting access. It includes English and Bangla labels, verification time, cloud sync freshness, bridge and printer warnings, access expiry and backup age. Financial amounts separate pending sale totals, gross cash movements and payouts. The panel reports queue and review status. It cannot certify a physical cash count or general internet availability.

### 13 • Setup and pairing

The [setup check](../../infrastructure/local-server/setup.mjs) accepts `--check` and exits after read-only installation checks. A rehearsal against local PostgreSQL confirmed zero created roles and databases and no profile directory. Device access guides staff through server assignment, counter choice, destination confirmation and supervised drawer verification. PC codes accept spaces and hyphens for readability. No installer or real staff invitation was issued.

### 14 • Managed rollback

The Windows [service administrator](../../infrastructure/local-server/windows/services.ps1) supports an explicit rollback plan for an earlier signed build. The [release verifier](../../infrastructure/local-server/release.mjs) checks both inventories, release numbers, role, schema and event protocol. Existing stopped-service, browser backlog and backup checks remain. Preview tests cover all 15 role and action combinations. Synthetic signatures exercise acceptance and rejection paths. Applying a signed build with real service identities and restarting Windows still need rehearsal.

### 15 • Multi-branch alerts

The cloud branch view filters to locations needing attention. The [monitor](../../infrastructure/local-server/monitor.mjs) includes printer faults and delayed shift uploads, sends state transitions and retries unacknowledged delivery. Tests use a controlled transport. No external receiver was contacted. A branch without a verified backup is flagged.

### 16 • Disaster recovery

The [recovery tool](../../infrastructure/local-server/recovery.mjs) has a drill that checks the expected identity and signed metadata, restores the mirrored encrypted backup into a newly named recovery database and compares evidence. It reports snapshot age and restore duration. The test mirror is a separate local directory. Geographical separation, independent key custody, remote retention, recovery on replacement hardware and a measured production recovery objective remain unverified.

### 17 • Operational qualification

The recovery qualification command checks outstanding work, returns, shifts, cases, cash variances, unbalanced journal entries, work-to-drawer mismatches and missing sale synchronization markers. Exit 2 requests review and leaves the copy quarantined. A historical variance still requires inspection even if already signed off. The Windows CI job now runs the complete local-server test group. Consult the [deployment guide](../../infrastructure/local-server/DEPLOYMENT.md) and [operating guide](../../infrastructure/local-server/OPERATIONS.md) for commands and recovery boundaries.

## Measured results

| Test group | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Backend regression and clock checks | 335 | 0 | 1 |
| Additional commission, credit, advanced inventory, pricing and scripted sync checks | 40 | 0 | 0 |
| Real local cloud and LAN API processes | 30 | 0 | 0 |
| POS components, offline behavior and print queue | 173 | 0 | 0 |
| Local server, recovery, alerts and Windows previews | 19 | 0 | 0 |
| Hardware bridge | 31 | 0 | 0 |
| **Distinct final results** | **628** | **0** | **1** |

These totals combine the selected regression runs during implementation. Reruns count once. POS coverage includes a 172-test run in 24 files and a focused rerun with an additional USB short-write case. The separate legacy sync suite passed twice after isolation. The database-backed attachment round trip was skipped because live storage was unavailable. No claim is made that every application in the repository was tested.

### Two-counter results

- The final run completed 500 offline checkouts in 41.729 seconds with a median of 154 ms, p95 of 254 ms and p99 of 267 ms. The next two requests competed for the last unit. One succeeded and the other returned a conflict. Both servers had **501 distinct receipt origins totaling 50,100.00**. The remaining allocation was zero. Both drawers opened at 10.00 and closed at 25,110.00 and 25,010.00 with matching expected and counted cash.
- The confirmed sales backlog cleared in 58.75 seconds from API availability. The test waited separately for return and shift confirmation. The final fixture contained 559 acknowledged shift records, 258 confirmed cash outcomes, zero pending return holds and zero unconfirmed store decisions. The cloud contained 530 balanced journal entries with 2,089 lines. Both debit and credit totaled 72,697.25 across all exercises.
- In an earlier run the 500 sales took 20.646 seconds with p95 of 142 ms. Sales cleared in 75.171 seconds. The test then revoked the agent with 411 shift events and 211 return outcomes still pending. This led to bounded multi-page shift reporting and faster release processing that prioritizes actual payouts. The final test explicitly checks each queue before revocation. Builds and other test processes shared this PC during the runs. The timings are observations, not store capacity guarantees or a controlled speed comparison.

### Backup drill and expected review

The encrypted dump and authenticated sidecar were mirrored and read back. A wrong expected fingerprint was refused before a recovery database was created. Restore and comparison took **16.518 seconds** on this host. All 38 tracked tables matched, covering 514 accepted receipts and 22 store decisions. The 22 events, actions, proofs and approvals also matched independently across the store, cloud and restore. A fresh connection confirmed recovery mode and default read-only transactions.

**Qualification returned review required, as intended.** One earlier shift deliberately counted 129 against 130, and the final revocation test deliberately cleared one acknowledged sale’s local sync marker. The recovery report identified exactly those two discrepancies. It found zero unconfirmed queues, mismatched work movements, open shifts, pending shift events, unresolved cases or unbalanced local journal entries. The separate maintenance preflight passed because it checks backup freshness and outstanding work. Passing maintenance does not clear a financial review. The copy was never promoted.

### Issues found and corrected

- The initial comparison used each database’s local sale UUID. Commercial origin is preserved separately. The final comparison uses the original receipt ID, commercial digest, operator, shift, counter, amount and client reference.
- The first recovery query compared a text operation ID directly to a UUID. The join now compares their text representations in both the dashboard and qualification queries. The final integration suite queried the reporting endpoint directly.
- The scripted sync fixture initially saw an older synthetic branch in the shared test database, causing seven failures. It now preserves and restores the test streams under a test-only lock. A cleanup type ambiguity was corrected and two consecutive runs each passed all eight tests.
- The first USB simulator omitted interface configuration. With the simulator corrected, an incomplete write produced an uncertain result and no automatic fallback copy. No actual printer was used.

### Build, remaining work and rollout

Backend, POS and HardwareBridge TypeScript checks passed. The POS production build and offline Chromium smoke test passed. The smoke test checked cash checkout status and incomplete legacy receipt visibility. Build output included existing chunk size, mixed import and dependency annotation warnings. The test database service was stopped and no test listener remained on ports 3100, 3200 or 55783. Temporary local test databases, logs, builds and encrypted drill files remain outside the repository.

Before a live pilot, test the actual Windows service users, signed package installation and rollback, representative branch hardware, printer paper and drawer observation, full-shift outages, physical power interruption, live attachment storage, alert routing and a separate recovery machine. Branch staff should count real drawers and verify copies in English and Bangla. No production deployment or Step 18 rollout is included.
