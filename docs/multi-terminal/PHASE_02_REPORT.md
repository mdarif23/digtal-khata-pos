# Phase 02 implementation and verification

**ezPosHardwareBridge · ezPosLocalServer · POS · 14 December 2026**

**Release decision — hold production deployment.** Phase 02 is implemented for controlled qualification. Existing installations need a migration and reconciliation review. No live store, service, credentials, printer or drawer were changed. Phase 03 has not started.

## What changed

| Plan objective | Implementation | Evidence |
|---|---|---|
| Explicit runtime | Store startup checks the database profile, migration 0242, fingerprint, cloud origin, business, branch, assignment and protected credential. An unverified store returns HTTP 503. The store mounts selected routers and skips platform bootstrap, scheduled cloud jobs and sale email dispatch. | [Runtime](../../ezPosBackend/src/store/runtime.ts), [startup](../../ezPosBackend/src/server.ts), [routes](../../ezPosBackend/src/app.ts) |
| Separate identities | Store agents are excluded from counter listings, management, bridge authentication and drawer commands. A PC uses a terminal ID plus its own HttpOnly cookie. A newly paired bridge has a distinct UUID and hashed credential. The browser retains a branch-specific station across cashier changes. Staff use individual sessions. | [Terminal service](../../ezPosBackend/src/modules/hardware/terminals.service.ts), [station checks](../../ezPosBackend/src/middleware/terminalContext.ts), [browser binding](../../pos/src/auth/terminalBinding.ts) |
| Enrollment and recovery | Managers issue one-time codes at Hardware settings. The server CLI, bridge CLI and browser present the destination before activation. Store and bridge credentials use Windows DPAPI under the pairing account. Activation, rotation, replacement and revocation are recorded. Server rotation keeps the machine assignment. Replacement requires prior revocation and a manager confirmation of isolation and reconciliation. | [Device API](../../ezPosBackend/src/store/devices.routes.ts), [code exchange](../../ezPosBackend/src/store/enrollment.ts), [store CLI](../../ezPosBackend/src/store/enroll.ts), [bridge CLI](../../ezPosHardwareBridge/src/index.ts) |
| Staff controls | A manager grants eligible staff local access. The store sends the code and email to the cloud for approval. The independent password is hashed locally. Every authenticated store request and refresh checks the grant version and expiry. Sync replaces membership links and permissions in a transaction. Changed grants invalidate existing access. Terminal management and drawer opening without a sale require online approval. | [Access policy](../../ezPosBackend/src/store/access.ts), [sync worker](../../ezPosBackend/src/sync/sync.agent.ts), [sign-in](../../pos/src/features/hardware/components/StoreAccess.tsx) |
| Writer ownership and stock | A database session lock elects one local process. The cloud checks the current generation on managed sync requests and rechecks the assignment inside new receipt and customer transactions. Server enrollment reserves a manager-selected share of available units. Store checkout spends the local budget. Cloud acceptance releases the matching hold and records consumption in the sale transaction. | [Migration](../../ezPosBackend/drizzle/0242_store_identity.sql), [transaction checks](../../ezPosBackend/src/store/fence.ts), [sale engine](../../ezPosBackend/src/modules/sales/sales.service.ts) |

## Working at a counter

1. In cloud **Settings → Hardware**, select the branch and review stock. Enable enrollment in the reviewed cloud environment and issue the store server code. Pair the stopped server under its intended Windows account. Confirm the displayed business and location. Start the worker only after reviewing the assignment.
2. Issue the operator’s staff code on the cloud. At the local POS open `/?store-login` and select **Set up or renew access**. A manager issues their own code for their own account.
3. Under **store** Hardware settings add or select the counter, issue a PC code and register the target browser. Check the branch and terminal before confirming. Verify the PC with a second cashier after signing out the first one.
4. Use the counter’s bridge pairing action for a physical drawer. The installer confirms the business and branch separately. Renew through **Replace or renew bridge**. An end-to-end delivery acknowledgement proves that the simulated printer received bytes. Physical opening requires a supervised hardware check.
5. If the internet fails, keep using the verified local server within its remaining grant. If the local server fails, stop new store checkout. Preserve pending receipts and browser queues. Reconnect, allow synchronization, compare receipt keys and quantities and investigate any mismatch before resuming.

See the [deployment and recovery procedure](../../infrastructure/local-server/DEPLOYMENT.md) and [read-only identity review](../../infrastructure/local-server/identity-review.sql). The original [Phase 00–01 report](PHASE_00_01_REPORT.md) remains the baseline.

## Verification

Isolated Windows runs used Node.js 26.13.0, PostgreSQL 18, separate synthetic cloud and LAN databases and a loopback printer simulator. Totals count the final selection once. Build checks, migration rehearsals and the printer simulation are additional. This is targeted regression coverage across the affected applications.

| Automated selection | Passed | Failed |
|---|---:|---:|
| Nine backend integration suites covering terminals, LAN sync, sync worker, offline terminals, multi-terminal, replay, credit, cash management and registers | 86 | 0 |
| [Two-process cloud and store scenarios](../../ezPosBackend/src/test/crossMode.integration.test.ts) | 13 | 0 |
| POS tests across 11 files, including enrollment, binding, payments, receipt recovery and offline handling | 56 | 0 |
| Bridge tests including CLI verification and Windows credential storage | 25 | 0 |
| Clean setup guards, legacy pairing and managed CLI delegation | 4 | 0 |
| **Total** | **184** | **0** |

- The two-process tests used manager-issued codes and the real enrollment CLI. They checked code reuse, branch mismatch, duplicate server assignment, the single-instance lock, invalid station proof, refresh, location selection, role removal and expired access.
- The cloud rejected a competing checkout against fully reserved stock. Server rotation preserved the original reservation. The replacement inherited the remaining budget. A sequence of sales, restart, offline replay and restore left one of ten units. An attempted sale of two more was rejected. Replaying previously synced receipts created no duplicates.
- Revoking a running server moved the store into recovery on verification. A new checkout returned 503. A receipt marked pending in the recovery fixture remained present. The suite uses synthetic database edits for clock expiry, role-link removal and restore conditions.
- Bridge end-to-end verification covered destination preview, pairing, command delivery, acknowledgement and audit records. The loopback printer received the expected five bytes. The CLI tests also covered cancellation and preservation of prior settings on verification failure.
- Backend, POS and bridge TypeScript checks passed. The POS run emitted React test timing and Node local-storage warnings. No tests were skipped in the counted runs. The full repository suite, live payment processing and physical hardware were outside the isolated run.
- A fresh Windows setup installed dependencies, migrated and compiled in a disposable directory. The repeat-install guard preserved the existing environment file. The final startup check was exercised separately against the installed database with the production profile. Mismatched profiles, a wrong fingerprint and a missing 0242 journal entry were rejected. A paused, unenrolled instance returned 503 for health and checkout.
- The migration rehearsal caught a reference to journal entry 0241 in the initial startup guard. It now checks 0242. The missing-entry test removed the marker inside a transaction, observed rejection, rolled back and verified successful inspection. The read-only support SQL passed on cloud, LAN and upgrade fixtures.

### Upgrade rehearsal

A copy of the prior phase’s restored database was upgraded twice. The ordered checksum over every sale row matched before and after. The migration classified the database as a store with recovery enabled and no new credential. A legacy database needs review before enrollment.

| Measurement | Before | After |
|---|---:|---:|
| Sales | 34 | 34 |
| Sum of final totals | 3,757.50 | 3,757.50 |
| Sales with a null sync timestamp, all statuses | 31 | 31 |
| Terminals | 15 | 15 |
| Hardware commands | 6 | 6 |
| Users | 10 | 10 |
| Refresh token records | 8 | 8 |

The narrower completed POS and offline queue contained 29 receipts worth 3,337.50. A null sync timestamp alone is insufficient to count the operational backlog.

## Decisions and rollout limits

- **Defaults chosen for this implementation.** Store, staff and PC invitation codes last ten minutes. New device credentials last 90 days. Staff access and the latest store verification each have a 24-hour limit. This implementation uses typed codes. Finalize these durations and renewal procedures before pilot use.
- **Compatibility.** Cloud server and staff issuance defaults off. Existing cloud counter binding remains available for unmanaged terminals. Enrolled stations require cookie proof. Existing plaintext bridge credentials remain readable until re-pairing. The updated bridge requires the backend preview endpoint. An old LAN secret alone cannot start the new writer. Keep legacy sites on a reviewed migration path and preserve previous installations.
- **Stock.** Only whole untracked, non-weighted units qualify. The selected percentage is rounded down by variant after existing holds. The reservation reduces cloud availability. Automatic replenishment and automatic return of unspent reservations are absent. A revoked allocation stays reserved pending reconciliation or replacement. Validate stock, receiving and any external integrations before piloting.
- **Disconnected ownership.** A disconnected host cannot immediately learn of revocation. Its last verified window is bounded. The manager’s isolation and reconciliation confirmation is an operational control. The system cannot prove physical isolation. Stop if any prior host, pending work or credential scope is uncertain. Never operate two restored copies.
- **Scope of the Windows test.** DPAPI ran under the test account. Windows service installation, a different account, a second physical machine, trusted HTTPS, a full interactive browser shift, extracted bridge packaging, printer drivers, physical drawer and real WAN interruption still need a pilot. The automated replacement used a stopped instance on the same Windows machine.
- **Remaining operational gate.** Keep production rollout on hold until the store inventory, backups, restore procedure, real device tests and reconciled opening quantities are signed off. If an activation fails after cloud exchange, check the cloud assignment before retrying. Pause the worker, preserve the local database, revoke or rotate as appropriate and reconcile. Avoid reversing the migration on a live database or opening an old writer against an active allocation.

### Workspace and cleanup

The temporary PostgreSQL instance was stopped and the three test ports were closed. The earlier automatic approval review blocked deletion of the shared test directory. The synthetic databases, test-only credentials, logs and isolated builds remain under `%TEMP%\ezpos-p01-a73edf561d`. Never reuse these files for a store. Migration 0242 was applied only in the disposable cluster. No deployment or Git commit was made. The workspace still includes the earlier Phase 00–01 changes.

**Phase 03 remains on hold.** No new event synchronization or subsequent-phase work was started.
