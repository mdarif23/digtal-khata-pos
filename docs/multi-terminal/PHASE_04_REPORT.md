# Phase 04 · Stock protection across outages

**14 December 2026 · ezPosLocalServer, ezPosBackend, POS and ezPosHardwareBridge**

## Decision

Keep production rollout on hold pending branch qualification. This work changes the managed store sync path, checkout and reservations. It adds migration 0244 and support scripts. The hardware bridge protocol and device drivers are unchanged. No production migrations, deployments, hardware commands or store credential changes were performed. Phase 05 remains on hold.

## What changes for staff

- **Internet down, store server reachable.** Authorized cashiers keep using the same LAN server. Its database serializes competing checkouts against the remaining branch grant. The existing verification period still applies.
- **Store server unreachable.** A browser already open on a verified station can record a cash sale against an unexpired store allowance. The IndexedDB transaction saves both the debit and the queued checkout. The POS rejects a missing or old-format allowance, insufficient quantity, and disconnected batch or serial sales. Preserve the browser profile and sync the original transaction when the server returns. A missing reply after a connected LAN submission stays on the original retry path.
- **Stock held elsewhere.** Checkout explains when another offline register holds the stock. Reconnect that register and check its outstanding work. Time passing alone never returns its outstanding stock to the pool. An unused hold can still prevent the same till from selling its last units through connected checkout.
- **Recovery.** Keep receipts, leave data intact and stop selling from a branch showing recovery. Run [stock review](../../infrastructure/local-server/stock-review.sql) and compare the cloud and store after uploads drain. The repair request is a separate, guarded operator action.

## Implementation against the plan

| Area | Behavior and evidence |
|---|---|
| Stock authority | [Enrollment](../../ezPosBackend/src/store/enrollment.ts) assigns shares after other commitments. [Checkout](../../ezPosBackend/src/modules/sales/sales.service.ts) uses aggregated base demand including BOM components. [The grant check](../../ezPosBackend/src/store/fence.ts) accepts up to three decimal places. [Browser allocations](../../ezPosBackend/src/modules/offline/offline.service.ts) and web reservations lock the same inventory rows. Card holds, transfers and connected checkout account for outstanding browser quantities. |
| Movement accounting | [Migration 0244](../../ezPosBackend/drizzle/0244_stock_revisions.sql) assigns a UUID to each committed inventory quantity effect, including returns, receipts, transfers and adjustments made through stock writes. A transfer between branches has a source and destination effect. Sale effects also carry the original sale UUID through replay. The store deduplicates cloud effects by UUID and matches each local sale against its net confirmed quantity per variant. A successful event upload by itself cannot mark a stock movement confirmed. |
| Confirmed stock | The store position view limits the confirmed physical balance by the confirmed grant and adds outstanding local changes. For example, seven assigned units with two sold locally leave five. After confirmation, the baseline becomes five and the pending change becomes zero. Live checkout uses the transactionally decremented budget and stock. Additional cloud receipts increase physical stock without automatically granting it to an isolated branch. |
| Revision and repair | [Publication](../../ezPosBackend/src/sync/stockFeed.ts) reads a repeatable PostgreSQL snapshot. A branch publication row serializes revisions. Each manifest carries scope, generation, request, previous cursor, revision, row count and per-page SHA-256 digests. [Store apply](../../ezPosBackend/src/sync/applyStock.ts) persists pages outside live tables and revalidates them. Shared checkout locks and an exclusive final apply lock protect the last revision, queue and movement checks. The cursor commits with the data. Routine pulls cannot replace existing live stock quantities. |
| Catalog | Revisions compare committed projections, including rows that commit late. The feed includes products, variants, aliases, brands, categories, units, conversions, BOMs, tax links, customer UUID mappings, groups, pricing settings and rules, price lists, assignments, schedules, campaigns, promotions and expiry policies. Dependent removals run in reverse order. Removed products and variants become inactive to preserve history. The legacy sync client remains available for compatibility tests. |
| Batches and serials | Store batch rows keep the cloud ID, scan code, lot, cost and dates. The projection clears purchase, receiving and source-batch links and excludes recalled or quarantined quantities. Existing batch balances may decrease, but routine pulls cannot replenish them. Store batch checkout requires an explicit selection. Serial stock has no isolated grant. Stale locally available serials are quarantined and sold rows stay unavailable. |

## Verification

The final test matrix contains **341 distinct passing automated cases**. Overlapping targeted reruns are excluded. The clean installation and bridge end-to-end exercise are separate smoke checks.

| Suite | Passed | Coverage |
|---|---:|---|
| Backend regression and inventory | 232 | Event protocol, terminals, LAN client and server, offline replay, two-till contention, web reservations, cash registers, credit, inventory, UOM, FEFO, purchases, transfers, counts, storefront and reporting |
| [Revision integration](../../ezPosBackend/src/test/stockRevision.integration.test.ts) | 4 | Corruption, generation mismatch, interrupted page resume, rollback, a receipt arriving during pull, 201 queued entries with the last still unresolved, a forced repair blocked by unmatched effects, and competing workers |
| [Cloud and LAN topology](../../ezPosBackend/src/test/crossMode.integration.test.ts) | 17 | Separate PostgreSQL databases, server rotation and replacement, outage and restart, browser hold replay, purchase-parent isolation, 205 aliases over multiple pages, schedules, UOM, reversed commit order, removals, fractional adjustments and serial quarantine |
| POS | 59 | Twelve files covering binding, hardware settings, offline checkout, grant arithmetic, batch snapshots, receipt dialogs, payments, delivery and drawer commands |
| Bridge | 25 | Command handling, pairing and adapter behavior |
| Local server setup | 4 | Existing installation protection, origin checks, pairing and identity verification |

- Backend, POS and bridge typechecks passed. The clean production-profile installation used cached dependencies and an isolated PostgreSQL role. Verification exercised all three migration markers, repeated setup refusal, wrong fingerprint and runtime rejection, and blocked checkout in recovery.
- The end-to-end bridge check paired a test terminal, sent one command to a mock TCP printer, verified the five expected bytes and checked the audit trail. It did not measure physical drawer movement.
- A missing component initially returned a generic 404 and interrupted the following production test. Checkout now reports the component-specific 400. The standalone advanced inventory fixture also declares its multi-location feature so results are independent of suite order.
- The first paginated schedule test exposed array serialization in the PostgreSQL client. The apply transaction rolled back and preserved its prior revision. The writer now serializes JSON columns explicitly. A separate run lost its LAN connection during replacement under concurrent load. The isolated repeat completed successfully. The cause of the reset was not established.
- Direct SQL checks rejected release of an active store reservation and a quantity reduction below it. After replay the test variant had nine distinct source IDs for nine effects, three physical units, one assigned unit, zero pending effects and one outstanding browser hold. The review script showed no balance mismatch. The repair script refused the real fixture with outstanding work and accepted a clean temporary-table fixture with matching generation and revision.
- The isolated test cluster was stopped and ports 3100, 3200 and 55783 were confirmed closed. The synthetic databases, test-only credentials, logs and production-profile test installation remain under `%TEMP%\ezpos-p01-a73edf561d`. Never reuse these files for a store. The earlier automatic approval review rejected recursive removal of the shared test directory. No production data was used.
- The 201-entry test exercises queue gating with synthetic event rows, alongside an existing scripted upload test. It does not simulate 201 individual customer checkouts against live payment infrastructure. The real topology test exercised ordinary checkout, outage recovery and duplicate delivery with a smaller set of sales.

## Deployment, review and rollback

1. Follow [deployment section 6](../../infrastructure/local-server/DEPLOYMENT.md). Back up both databases, protect browser queues and reconcile existing holds. Prior releases may have already expired allocations. Migration cannot establish whether a disconnected PC spent them.
2. Upgrade cloud schema and service, then the store and POS during a controlled window. Check migrations 0242 through 0244. Keep legacy agents stopped and enrollment disabled until the pilot is ready.
3. Use [delivery review](../../infrastructure/local-server/delivery-review.sql) and [stock review](../../infrastructure/local-server/stock-review.sql). Confirm generation, outstanding events, pending quantities, active holds and the cloud physical count. Test a real weighed product, purchase batch, unit conversion and scheduled price in the pilot branch.
4. For a reconciled branch only, [request stock repair](../../infrastructure/local-server/request-stock-repair.sql) requires the current generation and revision. Verify one affected row. It schedules a verified full projection for the next sweep. The script rejects outstanding browser balances, unsynced receipts and unmatched local effects. Recheck the new revision before reopening.
5. If verification fails, stop checkout and pause the affected service. Preserve the last verified revision, stage and receipt queue. Restore backups into an isolated environment, reconcile all subsequent sales and grants, then plan a coordinated cutover. Avoid running an old sender or dropping the new schema against a live branch.

## Decisions and remaining limits

- The plan specified a bounded share without a percentage for browsers. I chose **25% of currently free units per requested variant** for automatic browser preparation. Whole units round down, so fewer than four free units can yield no automatic allowance. Explicit full-allocation requests retain the existing behavior. The expiry of a newly issued managed browser grant is capped at the verified server window. No automatic reclaim or top-up of the store budget was introduced.
- I chose **100% exclusive assignment with no other holds** for tracked batches. An isolated branch cannot verify future cloud recalls or timezone changes while disconnected. Require a staffed pilot and a documented stop-sale process. Serial sales remain cloud-only. The browser cannot start a new offline store login.
- Inventory changes are captured as database effects. Non-sale effects have independent UUIDs, without a source-document browser or a new offline return, transfer or purchasing workflow. The existing cloud open-mode replay path can still surface an uncovered historical sale for manager review. The managed store budget remains a hard ceiling.
- A mismatch puts the managed store in recovery. This is broader than the plan's per-item freeze. It protects consistency while the responsible SKU is investigated, at the cost of branch availability.
- The publisher computes a full scoped projection each sweep and retains a base and candidate. Transport is paged. Publication and final application still use memory proportional to the catalog or revision. Measure peak memory, database growth, lock duration, sync frequency, page limits and retention with real branch volumes before deployment. There is no new automated purge policy.
- The checks cover synthetic databases and a simulated TCP printer. They do not certify physical hardware, browser storage loss, extended power cuts, every pricing rule combination or production scale. Financial receipt reconciliation remains Phase 05.
