# Checkout synchronization assessment

15 December 2026 · Phases 00–02 · Engineering review on development

**All three prerequisites are met. The owner authorized [Phase 03](phase-03-workspaces.md). Release remains on hold.** All 39 selected Playwright cases and 30 paired-server tests passed. On 15 December 2026 the product owner approved the [disconnected limits](checkout-ownership.md#approved-disconnected-limits) for the initial internal pilot only. No limits have been activated.

## Phase 00 — Reproducible baseline

Starting commit `506c0c58230932d6eacd2a92771617118da2fce9`. Windows, Node 26.13.0, npm 11.7.0 and PostgreSQL 18.3. POS 0.0.0 and backend 1.0.0 are package labels. Use the commit for compatibility. The existing Drizzle journal applied 255 entries through 0254_store_count_scope to a new cluster. The backend and website lockfiles had local edits at entry and were preserved.

| npm lockfile directory | Starting SHA-256 |
|---|---|
| Root | 63268055491B3C96A9586BBA65D5B594AA1128DA273688ABF6BE967244E2F0B6 |
| ezPosBackend | E718362FD586998517FA0311069E3D57AE323BF164ED469D7FE143E47E8C0361 |
| pos | 041140C052AFE99E1E0633A61E14A140F54A24E95F285B22E0170FF9F029F6CF |
| ezPosWebsite | E57A2E86513349D72DE5425A1BF192D3A022D7165EEFDF3722B9E5C02C8AB16E |

### Three sale paths

1. **Direct.** The configured API handles quote and POST /api/sales. Backend modules/sales/sales.service.ts commits the sale, item snapshots, payments, stock and movement. An open attributable session receives the cash posting through cashRegisters.service.ts. Without a required session, the existing fallback can audit unattributed cash. Read the invoice at GET /api/sales/{id}/receipt. Printing is downstream of commit.
2. **Device replay.** pos/src/features/pos/offline/db.ts stores a pending request by clientSaleId with cashier, business, location and terminal scope. offlineStore.ts checks the destination and scope on replay. An offline sale goes to /api/offline/sync on its original API. The server checks grants and posts or records a conflict. The original issuer owns the final receipt. A browser pending slip cannot clear a shop upload.
3. **Shop replication.** A managed shop captures the accepted local sale and event together. sync/outbox.ts leases events, waits on customer mappings and verifies receipts against sync/protocol.ts. sync/inbox.ts processes the cloud event. Cloud recognition and reporting reference the original local invoice and UUID. sync/applyStock.ts separately reconciles movements against a staged stock-catalog-v1 revision. The legacy row sender uses /api/sync/ops and only seeds an empty database. Never switch an enrolled shop to that sender on failure.

### Rehearsal and evidence

The test cluster listened on loopback port 58643. Existing local databases were excluded. A fresh ezpos_test and a separate ezpos_cloud_test were provisioned. The integration suites require the exact database name ezpos_test, so shop sender and cloud receiver tests ran separately against synthetic fixtures in ezpos_test. The sender used a scripted HTTP peer. The second database was a clean clone, not a paired deployment. Tests used multiple synthetic businesses, locations, cashiers and terminals, simulated bridge requests and mock payments. No merchant provider was contacted.

| Check | Observed |
|---|---|
| Original selection | 135 backend tests passed before behavior changes. |
| Control sale in salesUom.integration.test.ts | Each fresh SKU started at 30. One 12-pack at BDT 120 and two singles at BDT 12 produced a BDT 144 invoice, 14 units moved out and 16 left. Repeating the checkout key returned the same sale. Cash, drawer and due were 144 / 144 / 0 and 100 / 100 / 44 with a named customer. |
| Backend after changes | 140 passed across 16 files, then 30 passed across the three sync files including one more scope test. 141 distinct passing checks. Includes last-unit competition, cross-tenant terminals, same-key conflicts, customer dependencies, lost responses, trial and suspension. |
| POS | 25 passed across six Vitest files. Covers destination changes, register changes during replay, retry order, protection and manager retry UI. These tests mock storage or use jsdom. React act and localStorage warnings remain. |
| Initial browser attempt | Windows blocked child process startup before checkout. The follow-up below supersedes this result. |
| Restore | Restored a custom-format dump to ezpos_restore_p00 with no sender running. Source and restore matched on 991 synthetic sales, total 41,321, due 2,208, aggregate stock 2,901.75, payment rows totaling 79,313, register rows totaling 7,998 and zero unacknowledged events. These mixed-fixture checks compare copies only. Test nonempty queue recovery separately. |

### Repeat the checks

Use a disposable loopback cluster only. Set DATABASE_URL and E2E_DATABASE_URL to its ezpos_test database, DOTENV_CONFIG_PATH to an isolated test file, a temporary AUTH_JWT_SECRET, INTEGRATION_TESTS=1, EZPOS_RUNTIME=cloud, EMAIL_PROVIDER=none and PAYMENT_PROVIDER=mock. Verify the server port, database and profile before applying the existing journal. Never point the suites at a merchant database. Run npm ci at the repository root. From apps/api run npm run db:migrate, then run the following with PowerShell.

```powershell
$cases = 'salesUom salesReportingAmounts saleCharges saleIntents saleVoid heldSales cashRegisters offlineReplay offlineTerminal multiTerminal terminals syncAgent lanSync stockRevision saasAdmin'.Split(' ')
$files = @($cases | ForEach-Object { "src/test/$_.integration.test.ts" }) + 'src/test/eventProtocol.test.ts'
node ../../node_modules/typescript/bin/tsc --noEmit
if ($LASTEXITCODE) { throw 'Type check failed' }
node ../../node_modules/typescript/bin/tsc --outDir dist/rehearsal --noCheck --declaration false --declarationMap false --sourceMap false
if ($LASTEXITCODE) { throw 'Compilation failed' }
foreach ($file in $files) {
  node --test-force-exit ("dist/rehearsal/" + $file.Replace('.ts','.js'))
  if ($LASTEXITCODE) { throw $file }
}
```

### Follow-up on Windows

The follow-up used a fresh password-protected PostgreSQL cluster on 127.0.0.1 port 59644. The browser used ezpos_test. The two-server suite enrolled a real shop process against a separate cloud process on the same PC. Each used its own database. Email delivery was disabled and gateway responses were simulated. No merchant account, payment provider or production database was used.

| Check | Verified outcome |
|---|---|
| Paired servers | 30 passed, zero skipped. Coverage included enrollment and rotation, customer dependencies, lost responses, restart, stock reconciliation, cash movements, receipt replay, approvals, expired access and revocation. The last drill deliberately marks a sale unsynced after revocation to verify the shop blocks sales and retains that record. |
| Playwright | All 39 selected cases passed. The main run covered 4 concurrency, 13 lifecycle, 5 checkout, 1 queue and 15 SaaS cases. The dedicated two-API run covered the remaining concurrency case. |
| Two-API checkout | Concurrent replay returned one sale ID. Different payloads conflicted. The last unit sold once. Database checks found 42 distinct checkout keys, 42 payments totaling BDT 4,200, no remaining stock and balanced posted journals. |
| Browser recovery | Lost checkout responses across reload and network failure recovered one sale and one payment. Storage failure preserved the cart without submitting a sale. The IndexedDB probe retained the original key, payload and destination across reload and isolated changes of user, business, location and terminal. This used Chromium on Windows. Physical Android recovery is still untested. |
| Frontend and types | 70 tests passed in 13 Vitest files. POS and backend TypeScript checks passed. Development warnings about React act and Node localStorage remain. |
| Outage and restore | Two counters completed 12 sales while cloud was down and raced for the last unit. One more sale succeeded and one was rejected. A repeatable-read snapshot exported to pg_dump contained 13 unacknowledged sales totaling BDT 1,300. A separate pg_restore copy with no sender matched all 13 keys, amounts, cashiers, receipt UUIDs, digests, shifts, counters and outbox documents, IDs, states, generations and attempts. |
| Reconnection | The original shop process restarted, refused further sales with an expired verification and retained the receipts. After cloud returned, the backlog cleared in 13.147 seconds on this machine. The restored copy, original shop and cloud each had 13 unique keys and 13 distinct receipt origins with matching attribution and totals. The restored copy never transmitted. |

To reproduce, use the disposable test environment above with PostgreSQL tools on PATH. Use an explicit 127.0.0.1 database URL with a port and no query string. Reserve ports 3100 and 3200 first. The paired suite recreates ezpos_stage_cloud and ezpos_stage_lan and may reclaim listeners on these ports. Run only in a dedicated test environment.

```powershell
# From apps/api after migrating ezpos_test
node node_modules/tsx/dist/cli.mjs --test --test-force-exit src/test/crossMode.integration.test.ts
if ($LASTEXITCODE) { throw 'Paired test failed' }
Set-Location ../web-pos
npm run typecheck
npm test -- src/i18n/__tests__/ src/features/pos/offline/ src/features/hardware/components/StoreOperations.test.tsx src/features/pos/components/pos/__tests__/PaymentModal.test.tsx
$env:E2E_API_ORIGIN = 'http://localhost:15301'
$env:E2E_POS_ORIGIN = 'http://localhost:15302'
$env:E2E_WEBSITE_ORIGIN = 'http://localhost:15303'
$env:NEXT_PUBLIC_POS_URL = $env:E2E_POS_ORIGIN
$env:JOBS_ENABLED = 'false'
npm run test:e2e -- pos-checkout core-pos-concurrency core-pos-lifecycle saas-journeys queue-recovery --grep-invert "across two API" --workers=1 --reporter=list
if ($LASTEXITCODE) { throw 'Browser run failed' }
# The remaining case uses two API instances on ports 3015 and 3018.
$env:E2E_MULTI_API = $env:E2E_ISOLATED_PORTS = $env:E2E_CORE_POS_LOAD = '1'
npm run test:merchant -- --grep "across two API"
```

#### Findings

* The payment dialog previously let both cashiers confirm while a quote was pending. Submission refused the stale price and produced no sale request. Payment actions now wait for the in-flight quote while keeping disconnected cash and failed-quote retry available. The last-unit race passed three consecutive retests.
* For the return fixture, 10 received minus 3 sold plus 1 restocked left 8 units. The bound terminal reserved 2, leaving 6 sellable. Selling a 12-pack from 24 left 12 on hand, 6 reserved and 6 sellable. The tests verify physical and reserved quantities separately before comparing the API response.
* The batch test waits for the selected batch and offer in the quote request before asserting BDT 90. The keyboard test waits for setup to close before testing shortcuts. Parallel browser fixtures now have unique business slugs.
* The first purchase PDF request stalled the Windows API under the tsx watcher. Playwright now starts the source server directly. Development uses Node watch mode with tsx for TypeScript. Download and subsequent purchase search passed with all three configurations including the compiled server.

## Phase 01 — Failure analysis

| Risk and impact | First observed state and protection | Remaining release check |
|---|---|---|
| S01 · Critical · Overselling after a full page | Existing compatibility test already returned 200 pushed and one outstanding from 201. Managed repair refused even to fetch with one outstanding. The managed sender uses up to 100 events per claim. | Keep both boundaries covered. Never derive remaining work from response length. |
| S02 · High · Customer success hides a sale | Customer-only success already left one unsynced sale. The old sender counted the customer as pushed. It now reports zero sales pushed and uses the customer UUID for retries. | Verify cross-store customer conflicts before expanding replication. |
| S03 · Critical · Delayed or exhausted sale disappears | Exhausted legacy receipt already stopped uploads and pulls. Before correction the wrong branch counted one sale instead of zero. The paired count now excludes that branch while unexpected ownership still blocks replacement. Managed pending and needs_review events count even when delayed. | Manager checks original receipt, inspects both references and uses audited retry or escalation. No manual deletion or synced flag update. |
| S04 · Critical · Stale snapshot reverses local change | A real two-unit checkout during download already survived. A separate writer holding a batch-table write lock still allowed revision commit in the original code. The new test now observes deferral with unchanged cursor, then a successful apply after release. | Measure lock duration and starvation on a busy shop with a large revision. |
| High · Ambiguous or lost reply | A reply carrying both sale and customer IDs cleared the pending sale before the fix. Wrong type, mixed IDs, unrelated IDs and incomplete duplicates now retain it. Managed events use content digests, entity, reference and receipt validation. The 1,000-event receiver drill covered lost, repeated and reordered replies. | Legacy duplicate evidence is limited to the requested operation, sale ID and cloud invoice. Keep legacy transport out of enrolled deployments. |
| High · Incomplete or inconsistent stock | Bad hashes, generation mismatch, interrupted apply and unmatched local effects reject the revision. The commit rechecks the scoped union of unsynced receipts and outstanding events, sequence, stage and cursor under transaction locks. No network call runs under the final write locks. | A failed verification requires reconciliation. A busy writer defers the pull. Repeated deferrals need operator attention. |

### Hold, recovery and rollback

* For stock-only incidents set `EZPOS_STOCK_REFRESH_PAUSED=true` on the shop backend and restart. Leave the sender enabled. The test verified an upload completed, no replacement request ran and status showed the hold. The managed revision includes catalog and customers, so these downloads also wait. Existing verified grants still expire. No new unverified units may be sold. If the local allocation itself is suspect, put the store in recovery with `EZPOS_SYNC_PAUSED=true` and stop sales.
* Save redacted operation IDs and last revision. Compare local receipts, customer mapping, cloud acknowledgement, assigned units, holds, movements and shift totals. Resolve disputed receipts in manager review. Do not edit queue records, regenerate IDs or clear browser storage.
* Back up before rollback. Restore into an isolated network with delivery disabled, verify schema, assignment and queue against the original and reconcile with cloud receipts. Never run two senders for the same generation. For binary rollback keep full recovery on, restore the last compatible build and confirm it reads pending data. Older builds do not honor the stock-only switch.
* Re-enable only after confirming ownership and stock. Verify one controlled upload, one consistent revision and a reconciled close. Operations owns rollback and QA owns the browser and paired-server drills. Product owns pilot limits and release approval. The isolated restore does not qualify a live downgrade.
