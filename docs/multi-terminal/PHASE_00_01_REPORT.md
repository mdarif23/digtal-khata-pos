# ezPosHardwareBridge and ezPosLocalServer

## Phase 00 and 01 implementation report · 14 December 2026

**Decision — hold production rollout.** The repository changes and isolated checks are ready for review. Phase 00 still requires store-by-store operational evidence. Phase 02 has not started. No live database, installed credential, browser profile, hardware configuration or production service was changed.

### What was implemented

| Plan item | Result | Evidence |
|---|---|---|
| 00 · Inventory and containment | Read-only terminal and queue inventory, protected restore procedure, independent sync and managed drawer pauses, default hold on new local pairing. | [Inventory](../../infrastructure/local-server/inventory.sql) and [operator checklist](../../infrastructure/local-server/DEPLOYMENT.md) |
| 00 · Baseline and recovery | The audited checkout passed 103 selected tests. A PostgreSQL dump restored into a different test database with matching counts and values. | Reconciliation below |
| 01.1 · Store data | The v2 bootstrap exports active owners and assigned staff for the agent’s branch. User fields are ID, email, full name and active status. A missing eligible business creator blocks the snapshot. Alias deltas use the parent product. Products, variants, aliases and tax references are scoped. | [Cloud sync](../../apps/api/src/modules/sync/sync.service.ts) and [two-business tests](../../apps/api/src/test/lanSync.integration.test.ts) |
| 01.2 · Actual target | Terminal reads, history, command status, updates, deletion and rotation check the permitted branch. Moving requires both branches. Uploads preserve and recheck the sale location. The cloud rejects mismatches. | [Terminal tests](../../apps/api/src/test/terminals.integration.test.ts) and [agent tests](../../apps/api/src/test/syncAgent.integration.test.ts) |
| 01.3 · Receipt and inventory safety | A fresh database count includes blocked branches, exhausted attempts, unmapped customers and later pages. Stock initialization rechecks an empty store under transaction locks. Subsequent sweeps leave active balances alone. Settings show unavailable or interrupted sync. | [Agent](../../apps/api/src/sync/sync.agent.ts) and [status card](../../apps/web-pos/src/features/hardware/components/LocalSyncStatus.tsx) |
| 01.4 · Payments | Existing due receipts omit absent optional fields and pass cloud schema validation before upload. LAN checkout blocks new credit. Direct and split payment controls reflect this. Browser offline credit requires a previously known permissive policy. | [Sale service](../../apps/api/src/modules/sales/sales.service.ts) and [payment tests](../../apps/web-pos/src/features/pos/components/pos/__tests__/PaymentModal.test.tsx) |
| 01.4 · Drawer | Sale-linked requests require a completed cash sale, matching location and matching terminal when bound. A transaction lock prevents a second command for that sale. Ambiguous, missing, denied or unconfirmed managed operations stop without USB fallback. | [Command service](../../apps/api/src/modules/hardware/commands.service.ts) and [POS tests](../../apps/web-pos/src/features/hardware/drawerCommands.test.ts) |
| 01.5 · Installation | Fresh-install guards protect existing files, roles and populated databases. Setup uses journaled migrations and starts with sync paused. Both pairing paths verify identity before saving. Remote connections require HTTPS and refuse redirects. Local-only HTTP is for nonproduction use. | [Local server tests](../../infrastructure/local-server/setup.test.mjs), [bridge tests](../../apps/hardware-bridge/tests/pairing.test.ts) and [CI](../../.github/workflows/ci.yml) |

### Test results

The baseline was commit `13aeeaf3a26f81a6447370840d4e25d3ca393158`. Before changes, 54 backend, 8 cross-mode, 23 bridge and 18 POS checks passed. The final selection expands coverage and revises expectations where the plan intentionally changes behavior.

| Final checks | Passed | Failed |
|---|---:|---:|
| Terminal, LAN sync, agent, offline terminal, multi-terminal and offline replay integration | 60 | 0 |
| Real cloud and LAN processes with separate databases | 8 | 0 |
| Cash management, register sessions and credit limit integration | 25 | 0 |
| POS payment, terminal, drawer, offline and receipt tests | 51 | 0 |
| Hardware bridge unit and CLI tests | 25 | 0 |
| Local setup and pairing tests | 3 | 0 |
| **Total** | **172** | **0** |

Separate checks outside this count included the following.

- TypeScript checks passed for the backend, POS and hardware bridge. Git whitespace checks passed.
- An end-to-end bridge run exercised pairing, command creation, claim, TCP printer output, acknowledgement, POS status and audit entries. A simulated printer received the expected pulse. No physical receipt printer, drawer sensor, USB device or Windows spooler was exercised.
- A clean Windows install in a temporary folder with spaces provisioned a fresh PostgreSQL role and database, installed cached dependencies, applied migrations and built the server. The second run refused to proceed and the configuration checksum matched. Separate probes refused an existing role and a populated database before creating any files.
- A deferred customer acknowledgement, exhausted attempts and a 201-row queue each reported exactly one outstanding sale at the relevant checkpoint. The 201st sale cleared on the following upload. A deliberately dropped response and an empty acknowledgement retained the same receipt for retry. Restoring and replaying previously synced sales produced no duplicate cloud sale.
- Local testing used Windows, Node 26.13.0 and PostgreSQL 18.6. The repository CI targets Node 22 and PostgreSQL 16. Full repository CI and a production deployment were outside this run.
- During verification the new page fixture needed the actual database column and distinct invoice numbers. The payment test mock was changed to select responses by endpoint. Under concurrent load one payment test timed out and a later assertion failed. All 51 POS checks passed with one worker at the original timeout. The initial backend type check exceeded the default Node heap and was rerun with a 5 GB limit.

### Recovery drill

Synthetic data only. A custom-format PostgreSQL dump was restored to an isolated database. The queue predicate was completed POS or offline sales with no sync timestamp. These mixed test fixtures include cloud-side records. The totals are recovery evidence only.

| Metric | Source | Restored |
|---|---:|---:|
| Completed receipts | 32 | 32 |
| Total recorded value | 3,637.50 | 3,637.50 |
| Rows without a sync timestamp | 29 | 29 |
| Value without a sync timestamp | 3,337.50 | 3,337.50 |
| Missing values in that queue | 0 | 0 |

### Operational changes and remaining release gates

1. **Review legacy installations before rollout.** Old bootstrap and stock URLs return HTTP 426. Older agents stop uploading. Upgrade the components together in a staffed window. Preserve queued work. A previous agent identity requires branch verification before resuming. The patch does not erase previously exported hashes, remove stale grants or reset existing passwords.
2. **Prove local sign-in.** New mirrored accounts start locked. A separate store credential was provisioned in the test fixture. The cross-mode test verifies that the cloud password fails and the local one works. There is no new production enrollment or repair flow in these phases. Keep enrollment closed.
3. **Limit pilot operations.** Credit sales and ongoing stock replacement remain paused on LAN. New cloud receipts of stock will not automatically replenish the local store. Reconcile quantities and outstanding balances before affected work. An unknown offline credit policy blocks due checkout until the register reconnects.
4. **Verify each counter.** Unpaired USB use is manual only after an unambiguous lookup. Managed drawer pauses apply to new command creation and claims. Previously issued commands and manual USB require separate supervision. Verify printer model, cash drawer, power loss, service restart, TLS trust and Windows permissions at the actual site.
5. **Close Phase 00 in the field.** Named store owners, installation counts, historical exposure review, real backups, browser queues, peak load, permitted offline duration and recovery targets remain unverified. Record them in the [release checklist](../../infrastructure/local-server/DEPLOYMENT.md). Stop if any receipt cannot be accounted for. No production readiness claim follows from the test totals.

The temporary PostgreSQL server was stopped. Automatic approval review blocked deletion of the temporary test directory and its generated files. The disposable database, synthetic dump, test-only credentials, build and logs remain under `%TEMP%\ezpos-p01-a73edf561d`. Do not reuse them for a store.

No schema migration, dependency upgrade, deployment or git commit was made. Review this patch before beginning Phase 02.
