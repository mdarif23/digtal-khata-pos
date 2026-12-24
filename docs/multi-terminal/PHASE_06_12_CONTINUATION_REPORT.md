# ezPos Hardware Bridge and Local Server · Phase 06–12 follow-up

14 December 2026 · Windows x64 · PostgreSQL 18 · local qualification only

See the [critical implementation follow-up](PHASE_06_12_CRITICAL_REPORT.md) for the newer workday, packaging and recovery checks.

**Release decision — keep production rollout on hold.** The changes below extend the [previous baseline](PHASE_06_12_REPORT.md). Operational guidance is in the [store runbook](../../infrastructure/local-server/OPERATIONS.md) and [deployment checklist](../../infrastructure/local-server/DEPLOYMENT.md). The working tree contains earlier phase work as well. Nothing here authorizes a live upgrade.

## Findings and implementation

### 06 · Reconcile a store workday

- [Migration 0247](../../apps/api/drizzle/0247_branch_activity.sql) adds append-only branch activity, manager actions, manual approvals and observed drawer outcomes. Runtime and release checks require the new schema. Upgrade the cloud schema and API first. The new store payload extends the workday contract and an older strict API can reject it.
- New cloud events for managed branches cover linked refunds, cancellations, exchange sales, later collections, expense payments, payment reversals, voided expenses, receiving, supplier returns, transfers, discrepancies and non-sale inventory movements. A correction linked to an accepted sale retains the original UUID. The history starts with this migration. It has no historical backfill.
- [Workday delivery](../../apps/api/src/sync/operations.ts) keeps register uploads separate from the return feed. It accepts at most 50 shift events and returns up to 100 branch events per sweep. The feed waits for earlier transactions that can still commit. It checks branch, ordering and immutable content on replay. Long-running transactions can delay visibility. The store records evidence without invoking the ledger, stock, payment or drawer services.
- **Open** — Cloud is still the writing authority for these corrections and non-sale operations. A history entry cannot grant permission to spend or adjust stock offline. Independent local posting, concurrent refund and provider settlement across writers, reversal accounting, recurring jobs, prior-generation exceptions and a full financial day still require qualification. Retain eligible cash-only restrictions.

### 07 · Control drawer actions

- On the command API, `EZPOS_DRAWER_SECOND_APPROVER=true` makes a manual request wait for a different manager. Default is off for compatibility. A request requires a reason and stable ID. Waiting returns HTTP 202 with no hardware command. A manager with manual drawer and terminal management permissions approves within 90 seconds. The requester deliberately sends the approved request. The server consumes the approval within the command transaction.
- An attended observation can record opened or did not open for a completed or uncertain command within the allowed period. The original transport record remains available. An operator observation has different evidentiary value from a sensor. Replaying a sale or reconciliation cannot initiate the drawer.
- **Open** — Qualify power loss around the actual hardware write, physical feedback, repeat-open policy and printer sharing. Unbound standalone USB cannot supply the managed approval chain. Keep it outside managed checkout.

### 08 · Bridge and printer visibility

- The [bridge loop](../../apps/hardware-bridge/src/services/commandLoop.ts) reports version, selected route type and queue visibility alongside polling. Enumeration is cached for 30 seconds. Device contacts are coalesced. Fleet data excludes printer addresses. A missing or inaccessible queue can now be distinguished from an unverified one.
- **Open** — A listed printer can still be out of paper. The existing browser and WebUSB receipt paths remain. Managed receipt jobs, durable print ownership, shared spooler arbitration and sensor-based status are unqualified. Test real 58/80 mm USB and network printers in English and Bangla, under the intended service identities, during disconnection, rename, restart and paper-out.

### 09 · Recover from an outage

- [Counter preparation](../../apps/web-pos/src/features/pos/offline/resume.ts) verifies the prepared station, access, catalog, storage, matching application version and all lazy checkout assets. It repeats readiness checks after downloading. The Vite build produces a shell inventory. The release tool validates the entry script and asset names.
- [Protected offline access and copies](../../apps/web-pos/src/features/pos/offline/protection.ts) use a separate 16–256 character passphrase, PBKDF2-SHA256 with 600,000 iterations and AES-GCM with separate purposes. Only the most recently prepared operator can resume in the original profile. Access ends at store expiry or eight hours, whichever comes first. An explicit server denial blocks resume. No bearer token or manager privileges are restored. Online submission requires connected authentication.
- Manager export and comparison cover the current operator's queue on that counter. The 32 MiB limit protects the browser. A comparison reports matches, absent keys and conflicts. It cannot import a sale, overwrite a receipt or initiate a payment. Legacy unaddressed entries require explicit review. A pinned destination stays pinned.
- **Open** — Local browser storage, clock and OS access remain trust assumptions. Offline access cannot see immediate remote revocation. A protected copy does not encrypt all browser data. Test separate physical counters, actual profile recovery, quota exhaustion, upgrades during an outage, long outages and uncertain provider responses. A cloud or server backup cannot recover a browser-only receipt.

### 10 · Windows delivery

- [Service host](../../infrastructure/local-server/windows/ServiceHost.cs) and [administration script](../../infrastructure/local-server/windows/services.ps1) support separate store and bridge profiles, process locks, graceful stop requests, bounded lifecycle logging, dependencies and two restart attempts. The script previews changes by default. An applied install requires credentials and a verified release. Updates and removal require stopped services, an operator-declared empty browser backlog and [maintenance checks](../../infrastructure/local-server/maintenance.mjs) against local work and an authenticated recent backup from the correct source. A failed path update attempts to restore previous paths.
- QA exposed a signed test tree missing older migrations. The source journal listed 248, while the incomplete staging input had 149 SQL files. Setup failed on the missing first migration. Added a complete journal check before staging, release verification and database provisioning. The check rejects missing, empty, invalid or duplicate entries. Retired that test build and reconstructed input from a hash-checked complete archive. Never install an intermediate test artifact.
- **Open** — No production signature, live service registration, VM reboot or unattended upgrade was attempted. The earlier Windows Application Control block on unsigned execution remains respected. The launcher stages components. PostgreSQL provisioning, protected identities and ACLs, certificate trust, DNS and firewall still require separate administration. Counter-only maintenance needs coordination with a server. Repair is verification only. Rollback across schemas, interrupted install or removal, credential retirement and service readiness still need clean-machine tests.

### 11 · Manager and cashier experience

- [Manager review](../../apps/web-pos/src/features/hardware/components/StoreOperations.tsx) adds server-side receipt search, restricted branch history, approval controls and audited escalation or retry. Retry uses the original sale event and validates its identity and generation. Escalation records a local decision. It sends no notification to an external support desk.
- [Checkout status](../../apps/web-pos/src/features/pos/components/pos/SyncStatus.tsx) now tolerates legacy records missing their display summary. A real browser run exposed an exception when formatting an absent total. The receipt now remains visible with “Check original receipt · amount unavailable”. Protected copies and preparation share the status panel.
- **Open** — The current list has bounded results. Customer matching, guided monetary adjustments, enforced final reconciliation, complete localization and usability testing with five staff members on actual counters remain outstanding. Pilot staff must be able to recover without recollecting payment.

### 12 · Fleet and recovery

- The [cloud monitor](../../infrastructure/local-server/monitor.mjs) sends changes and recoveries to an operator-configured HTTPS receiver. It uses aggregate identifiers, advisory locking and retryable delivery IDs. Conditions cover stale contact, outstanding uploads, disputes, backup age, disk, certificate expiry, bridge contact and printer issues. No external destination was contacted or scheduled.
- [Logical backups](../../infrastructure/local-server/recovery.mjs) include authenticated source metadata. Isolated restore restricts ordinary connections before loading and removes runtime authority and access grants, revokes refresh tokens and defaults new sessions to read-only. The [physical archive tool](../../infrastructure/local-server/archive.mjs) protects base and WAL files, authenticates retries and rejects conflicting content under the same name.
- **Open** — Operate remote retention, independent key escrow and archive-arrival monitoring before promising any recovery target. Physical archives contain credentials and use protected plaintext scratch space. Test a clean replacement with the old writer fenced, new authority, receipt and stock reconciliation, browser recovery and measured data-loss and downtime intervals. Full transaction tracing, sustained concurrent fleet testing and coordinated multi-instance delivery remain open.

## Verification record

**594 targeted automated tests passed.** These are distinct selected cases across the run. The count excludes overlapping reruns, previous report totals, browser scripts, build steps and database drills. This is a targeted regression result. Other repository suites and production combinations remain unverified.

| Group | Passed | Scope |
|---|---:|---|
| Backend | 402 | Selected sales, refund, exchange, pricing, tax, cash register, accounting, customer, inventory, hardware, authorization and sync regressions |
| Stock revisions | 4 | Separate staged-page integrity, rollback, retries and revision tests |
| Two-server integration | 21 | Separate store and cloud processes and databases, lost connections, replay, replacement, revocation, access expiry, receipts, disputes and delayed transactions |
| POS | 126 | 123 cases in 18 files plus three synchronization-status cases. The final four-file rerun passed 19 overlapping tests |
| Hardware Bridge | 27 | Pairing, route selection, adapters, command lifecycle, expiry and execution evidence |
| Local Server tools | 14 | TLS, setup, package completeness, signing, backup, WAL, monitoring and maintenance |
| **Total** | **594** | **Zero final failures in these selections** |

### Additional evidence

1. **Financial reconciliation.** The two-server run produced six accepted receipts with matching identity and digests across store, cloud and recovered copy. Original totals were 1,300 tendered, 200 change and 1,100 sales, with zero VAT and due on this fixture. A separate cloud refund of 100 was linked once. Both databases held eight shift events and the same three branch activity events. A delayed transfer committed before delivery of the later refund. A duplicate refund was rejected. The manager escalation and retry test reused the original event. The [rollback fixture](../../apps/api/src/test/branchActivity.fixture.sql) also exercised ten activity categories and both payment reversals. Trigger fixtures check capture only.
2. **Browser.** [Chromium check](../../apps/web-pos/scripts/store-resume-check.mjs) used a fresh test profile, synthetic API and IndexedDB. It checked an explicit denial, changed counter, expiration, reduced permissions, absent token, sign-out, protected queue comparison, missing asset and preservation of a pending record. The staged release then cached all 373 listed build assets through the preparation function and reopened offline via its service worker. The actual checkout status UI handled the incomplete record. This did not take payment or simulate a real cashier's entire shift.
3. **Bridge.** Typecheck and the loopback end-to-end simulator passed, including five command bytes, status and audit events. No physical drawer opening, receipt output or sensor was verified.
4. **Build and setup.** Backend, store, POS, Vite config and bridge type checks passed. Production Vite build passed with large-chunk and third-party annotation warnings. Windows QA build 252 is test-only. All three role manifests were checked using temporary Ed25519 keys and their embedded ZIP hashes verified statically. Test EXE SHA-256 was `FF6E0E6FE591E743B92CE30102352B6EB8FC59D2804B485F52B43550474A3C27`. A copied server payload installed all 248 journal entries in an isolated database at a path containing spaces and Bangla. Repeated setup refused to replace the existing installation. Removing each of the six required markers within a rolled-back transaction caused rejection. Fingerprint and runtime mismatches failed. Unenrolled recovery returned HTTP 503 for health and checkout. The combined service plan was previewed only. Build 251 failed installation and is superseded. No installer executable was launched.
5. **Logical recovery.** A different database fingerprint was rejected by maintenance. Matching source verification succeeded. An encrypted dump restored to a separate database with recovery enabled, runtime credential cleared, no active access grants or refresh tokens, and default read-only sessions. Credentials and live store authority were never reused.
6. **Physical recovery.** A Windows stdout capture damaged tar bytes in the first drill. The implementation now uses PostgreSQL's native binary tar output. A second check read too early while the recovery listener was already available. The final isolated base-plus-WAL exercise waited for replay completion and recovered both the base row and a second row committed after backup. This proves the test sequence only. It does not establish recovery time, production retention or a zero-loss guarantee.
7. **Fleet.** Repeated cloud checks inside a rolled-back test produced one initial alert. Mock delivery covered failure, stable retry IDs and recovery. The [SQL benchmark](../../apps/api/src/test/workdayLoad.fixture.sql) sampled 1,000 page counts of up to 100 rows across ten synthetic branches with 100,000 temporary rows. Median was 0.495 ms and p95 was 0.971 ms. One thousand unchanged reports in a single transaction inserted or updated ten rows. This excludes network, authentication, serialization, concurrent traffic and persistent storage overhead.
8. **Containment.** All isolated database servers stopped and test listener ports were clear. No live migration, service registration, firewall or trust change, operational device command, external alert or deployment occurred. Local synthetic databases, logs, backup samples, test profiles and unsigned builds remain in the temporary QA directory. Earlier automatic approval review blocked recursive cleanup of temporary build directories. These files must never be used for deployment.

## Release gates in order

1. **Engineering and QA** — Rebuild from a clean checkout using approved dependencies and an independently pinned key. Exercise a publisher-signed installer on clean Windows VMs for all roles, interrupted upgrades, reboot, repair, replacement, rollback and removal. Verify service ACLs and preserved queues.
2. **Finance and store operations** — Run an opening-to-close day including failures, refunds, collections, discrepancy resolution and blocked tenders. Compare receipts, cash, tax, ledger entries and stock by original ID. Keep unqualified operations connected.
3. **Device and staff qualification** — Record actual printer models, driver versions, hardware outcomes and accessibility observations. Confirm that staff can recover ambiguous outcomes and use the correct fallback without duplicating payment.
4. **Operations** — Demonstrate external alert delivery, protected remote archive arrival and a replacement on another machine under measured recovery objectives. Verify old authority is fenced before issuing new authority. Admit counters only after independent sign-off.
