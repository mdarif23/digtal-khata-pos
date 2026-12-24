# Phase 03 · Recoverable store uploads

**ezPosLocalServer, ezPosBackend, POS and ezPosHardwareBridge · 14 December 2026**

**Decision — ready for review and controlled qualification. Keep the production rollout on hold.** Phase 03 covers the existing store customer creation and sale upload paths. No production migration, service change, credential change or deployment was performed. Phase 04 has not started.

## What a store operator can expect

- A successful store checkout now includes a durable outgoing event. If the database cannot save the event, it rolls back checkout and its stock changes. Saving a new customer also creates an event, even when that customer never buys anything.
- A failed connection can interrupt a response after the cloud has already recorded a sale. The next attempt uses the original event ID and content. The cloud can return the saved invoice details. Keep the printed store reference and avoid ringing the transaction again.
- The Hardware settings page shows outstanding uploads, customer dependencies, review counts and retry timing. A waiting sale can proceed when its customer is acknowledged. Unrelated work can continue while an individual event waits or requires review.
- During a coverage mismatch the sender switches to a persistent pause. New local events remain recorded while the store is otherwise authorized to trade. Phase 02 ownership, access, stock and verification limits still apply. If ownership is uncertain, stop checkout and preserve both sides.

## Implementation against the plan

| Objective | Delivered | Code |
|---|---|---|
| Versioned event | Version 1 carries an event UUID, entity UUID, business, location, agent, generation, counter, shift, operator, business date, timestamp, sequence, dependencies, provisional reference and SHA-256 digest. The digest covers the envelope and payload. The receiver validates fields and detects changed content. Approval tokens stay out of uploads. | [Protocol](../../ezPosBackend/src/sync/protocol.ts) |
| Atomic local recording | Checkout, offline sale application, customer creation and offline customer creation capture a snapshot in the same transaction as their business effect. Customer UUIDs are generated on both sides. Imports map cloud numbers to local records by UUID to protect against serial collisions. | [Capture](../../ezPosBackend/src/sync/capture.ts), [checkout](../../ezPosBackend/src/modules/sales/sales.service.ts), [customers](../../ezPosBackend/src/modules/customers/customers.service.ts), [offline service](../../ezPosBackend/src/modules/offline/offline.service.ts) |
| Atomic cloud receipt | The receiver serializes duplicate events, verifies store ownership, checks dependencies and commits the cloud effect and receipt together. A matching retry returns the original answer. Conflicting content is held for review. Store settlement checks event ID, entity, digest, kind, reference and result shape before recording ID and invoice mappings. | [Inbox](../../ezPosBackend/src/sync/inbox.ts), [sync API](../../ezPosBackend/src/modules/sync/sync.routes.ts), [writer check](../../ezPosBackend/src/store/fence.ts) |
| Bounded delivery | The sender groups by count and encoded UTF-8 bytes, splits size refusals, isolates an oversized event, respects throttling and recovers expired claims. Partial and reordered replies are matched by identity. Accepted records can settle independently. | [Outbox](../../ezPosBackend/src/sync/outbox.ts), [worker](../../ezPosBackend/src/sync/sync.agent.ts) |
| Controlled migration | Migration 0243 records the legacy population before filling missing IDs. Existing managed stores with historical rows start in shadow mode. Legacy events can only look up matching cloud records. Missing or ambiguous history goes to review. Cloud activation excludes legacy writes using the same assignment lock as checkout. | [Migration](../../ezPosBackend/drizzle/0243_recoverable_events.sql), [runbook](../../infrastructure/local-server/DEPLOYMENT.md), [read-only report](../../infrastructure/local-server/delivery-review.sql) |
| Operator visibility | The store status response and POS card include delivery mode, pause reason, outstanding records, blocked dependencies, review count and throttle time. | [Status API](../../ezPosBackend/src/sync/syncStatus.routes.ts), [POS status](../../pos/src/features/hardware/components/LocalSyncStatus.tsx) |

### Defaults and compatibility choices

| Control | Behavior |
|---|---|
| Request budget | At most 100 events and 80 KiB including the JSON envelope. A single larger event remains available for review. |
| Dispatch | Up to ten claimed pages per sweep. A claim lasts two minutes. A stale lease cannot settle a later claim. |
| Retries | Requests have a 30-second timeout. Retry delays use randomized exponential backoff up to ten minutes, subject to a longer server retry time. The existing attempt limit defaults to 20. |
| States | `pending`, `waiting`, `sending`, `acknowledged` and `needs_review`. The store retains the original event and the canonical response. |
| Delivery mode | `EZPOS_EVENT_SENDER=auto` activates fresh stores after coverage checks. Populated migrated stores remain in shadow until explicitly switched to `events`. Setting `shadow` holds uploads. A coverage pause is sticky. |
| Older records | Missing historical operator, shift or terminal context can be null. A missing customer UUID cannot establish a match. A legacy sale without an exact key, payload, customer, amount and timestamp match requires reconciliation. |
| Invoice numbers | The cloud invoice may differ from the provisional store invoice. Both remain available on the store. Existing receipt numbers are preserved. |

## Verification results

Isolated Windows tests used Node.js 26.13.0 and PostgreSQL 18. The final selected runs count each automated test once. Migration, crash simulations outside the suites, builds and hardware simulation are additional checks.

| Final selection | Passed | Failed |
|---|---:|---:|
| Nine backend integration suites plus event protocol tests | 92 | 0 |
| Real cloud and LAN processes with separate databases | 14 | 0 |
| POS frontend across 11 files | 56 | 0 |
| Bridge unit and CLI tests | 25 | 0 |
| Local installer and pairing tests | 4 | 0 |
| **Total** | **191** | **0** |

### Failure and recovery evidence

| Exercise | Observed result |
|---|---|
| Outgoing insert refused before local commit | No sale remained. Inventory and remaining budget matched their pre-test values. |
| Store restart after commit | The committed sale survived restart and reached the cloud once. |
| Cloud receipt insert refused inside checkout | A separate isolated database check confirmed that no sale or receipt remained and that stock and reservations rolled back. |
| Concurrent submissions of the identical sale | Both callers received the same canonical response. There was one cloud sale, one inbox record and one unit deducted. |
| 1,000-event replay | The stress fixture used 1,000 distinct customer creations through the HTTP receiver. It verified 1,000 distinct customer effects, one matching inbox entry and a valid local mapping per event. All 1,000 finished acknowledged. Sales were tested separately with real checkout transactions. |
| Lost reply and stale worker | The test discarded the first response after cloud commit, expired the leases and reclaimed the same IDs. The older claims settled zero rows. The retried replies matched the originals. |
| Missing, duplicate, corrupted and reversed replies | Of 100 claims, only the 97 with complete, unique matching results settled on that pass. The remainder were retried using their original IDs. |
| Network limits | Tests exercised UTF-8 size accounting, count limits, HTTP 413 splitting, single-record isolation, HTTP 429 deferral, retry dates and jitter limits. Size refusals and throttling were simulated at the transport boundary. |
| Customer created during disconnection | The dependent sale waited for the correct buyer. An independently created cloud customer remained distinct. A separate customer with no sale uploaded successfully. |
| Legacy matching and cutover | A known historical checkout matched its original invoice without reselling. An unknown historical key did not create a sale. After activation the previous transport could not create a customer. |
| Restored markers and missing confirmations | Earlier markers were repaired from recorded receipts. The latest generation’s abandoned sends were replayed. Sale counts and stock stayed unchanged. |
| Bridge | The end-to-end simulator verified pairing, command authorization, delivery of the expected five bytes, acknowledgement and audit records. No physical cash drawer was actuated. |

See the [protocol tests](../../ezPosBackend/src/test/eventProtocol.test.ts), [cloud receiver and replay tests](../../ezPosBackend/src/test/lanSync.integration.test.ts) and [cross-mode tests](../../ezPosBackend/src/test/crossMode.integration.test.ts).

The first backend type check found a field-narrowing issue in the offline customer transaction. The validated name and UUID are now captured before entering the callback. One new legacy test initially used a price of 80 after a preceding test changed the price to 90. Correcting the fixture restored the expected historical checkout. Backend, POS and bridge type checks passed. POS tests emitted React timing and Node local-storage warnings. These were targeted regression suites. The complete repository suite was not run.

A clean installation compiled in a disposable directory and started in the production profile. Re-running setup refused to overwrite the existing configuration. The startup checks rejected a missing migration marker for either 0242 or 0243, an incorrect fingerprint and an incompatible database profile. An unenrolled, paused instance returned HTTP 503 for health and checkout.

## Migration rehearsal

Migration 0243 ran twice on each populated synthetic copy. The ordered sale-row checksums matched after excluding only the newly added UUID column. Customer and mapping counts stayed unchanged. No missing customer or sale UUIDs remained.

| Fixture | Sales preserved | Total preserved | Customers | Existing mappings |
|---|---:|---:|---:|---:|
| Store-profile copy | 34 | 3,757.50 | 7 | 1 |
| Cloud-profile copy | 255 | 6,037.50 | 18 | 1 |

The store-profile fixture contained several synthetic businesses. The assigned business contributed 14 sales and two customers to the legacy register. The cloud copy contributed none. In a separate copy of the enrolled cross-mode fixture, two shadow sweeps produced the same nine lookup-only IDs with zero transport calls. Adding one uncovered customer paused delivery and retained all nine events. The support query reported one uncovered customer there and zero inconsistencies in the healthy store fixture.

## Release decision and remaining work

1. **Keep live rollout on hold.** Inventory and reconcile real queues, back up both databases, rehearse restore and measure migration locks and disk use at actual store scale. Adding UUIDs to historical tables can be expensive.
2. **Use the [cutover checklist](../../infrastructure/local-server/DEPLOYMENT.md).** Stop the previous sender, deploy cloud first, inspect shadow records and verify totals before enabling events. Never enable both senders or create replacement keys for uncertain operations.
3. **Treat review items as operational work.** Support must reconcile uncertain historical records, size refusals, exhausted attempts and mapping conflicts. The status card and SQL report expose these conditions. There is no automatic financial correction or general-purpose repair console in this phase.
4. **Pilot with actual equipment.** Windows service accounts, an extracted release bundle, a physical printer and drawer, prolonged WAN loss, production-scale sales volume and a full browser shift still need field qualification. The 1,000-event test does not establish peak checkout throughput.
5. **Preserve the Phase 02 restrictions.** Stock replenishment, batch, serial and weighted inventory behavior, price reconciliation and additional operation types were not expanded. Phase 04 has not started.

No production database, live customer data or installed POS service was used. No Git commit was made. The workspace includes the earlier phase changes. The temporary PostgreSQL instance was stopped and the three test ports were confirmed closed. The shared test directory remains at `%TEMP%\ezpos-p01-a73edf561d` because automatic approval review previously blocked its deletion. It contains synthetic databases, test-only credentials, build copies and logs. Do not reuse these fixtures for a store.
