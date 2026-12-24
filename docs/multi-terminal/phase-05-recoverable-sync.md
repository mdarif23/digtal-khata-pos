# Phase 05 — Recoverable shop replication

15 December 2026 · Development and isolated rehearsal

This phase covers enrolled shop servers and the existing web POS. It adds no database migration, changes no pilot limits and requires no switch to the [optional Phase 04 writer](phase-04-operation-receipts.md). The [ownership decisions](checkout-ownership.md) still apply.

## Uploads and recovery

The [store runtime](../../ezPosBackend/src/store/runtime.ts) holds a PostgreSQL session lock for its single assigned shop. A second runtime cannot own the same database. Closing the owner or losing that connection invalidates the identity. The [agent](../../ezPosBackend/src/sync/sync.agent.ts) checks the assignment before cloud requests and runs one sweep at a time. The [outbox](../../ezPosBackend/src/sync/outbox.ts) uses two-minute leases. Only the current unexpired claim can settle. A process crash can leave a claim waiting for that lease to expire.

A sale with a customer waits for the local UUID and corresponding cloud ID mapping. A locally created customer must also have a matching, acknowledged parent event in that branch. The cloud resolves the customer UUID in the business before recording the sale. A blocked sale does not consume a slot on an upload page. Other eligible sales continue. The original sale UUID, receipt evidence, local invoice, cloud sale ID and cloud invoice remain linked. A local invoice mismatch or a conflicting ID mapping holds that operation for review.

| Result | Shop behavior |
|---|---|
| Complete receipt matching the original event | Save the mapping, acknowledgement and sale marker together. |
| Lost reply, expired lease, duplicate or incomplete result | Keep pending. Look up the original event before another upload. Only an explicit absence permits a repeat POST. Invalid lookup replies leave the event pending. |
| Temporary error or throttling | Back off with jitter. Honor the server retry interval up to 24 hours. The configured attempt ceiling applies to explicit retryable event rejections. An unknown result stays pending verification. |
| Expired or rejected credentials, incompatible version | Stop the sweep and pause delivery. Successful verification of the assigned server can clear only this pause. Reconcile any separate coverage error. |
| Definitive rejection or conflicting evidence | Retain the original event for manager review. Never generate a new sale key to clear the queue. |

Cash and store-work decisions retain their original event IDs and existing confirmation protocols. Temporary failures use delayed retries. A transport outage alone cannot turn an unconfirmed payout into a permanent rejection. The settings card shows the age of the oldest recorded sale or customer upload and the reason for a hold. Cash, work and shift queues have separate ages and counts. Failed or incomplete streams preserve their last successful timestamp. Age is based on the original recorded time and can include time offline before upload.

## Downloads and fallback

The [publisher](../../ezPosBackend/src/sync/stockFeed.ts) captures one repeatable-read cut per branch. The manifest binds its previous cursor, revision, generation, stream, request, row count and page digests. Late commits appear in a later revision. Deletions travel as explicit removal records. Updated clients advertise sold-serial support with the X-Store-Serial-States header. The cloud sends only the branch, variant and serial identifiers needed to restrict locally known stock. Removing a restriction never restores saleability. Serial allocation remains cloud-controlled.

The [shop](../../ezPosBackend/src/sync/applyStock.ts) verifies the saved prefix before resuming. A gap or corrupt tail triggers a new download from the first unverified page. An invalid first page, invalid manifest or superseded publication starts a fresh request from the committed cursor. A failed validation or interrupted transaction cannot advance the cursor. Apply checks the full manifest, page order, item keys, pending effects, checkout activity and current assignment under the existing write locks. A late local checkout defers replacement. The revision and local changes commit together.

1. For a stock incident, set `EZPOS_STOCK_REFRESH_PAUSED=true` on the shop and restart. This holds the combined stock, catalog and customer download. Keep the upload worker running. Stop checkout if the existing allocation is suspect.
2. Preserve the original database and queue. Check the last successful revision and compare stock, receipt UUIDs, both invoice numbers and local effects with cloud records. Reconcile outstanding browser allocations and receipts.
3. If a full projection is necessary, use the [guarded repair request](../../infrastructure/local-server/request-stock-repair.sql) on the reconciled shop with the expected generation and revision. Check that exactly one row qualified. Resume the download with checkout stopped. Verify the new revision, quantities, batches and serial restrictions before reopening.
4. For a code rollback, drain or reconcile any staged revision with the compatible reader first. Keep receipt mappings and event history. Never replace live shop data with an older snapshot.

## Verification

Use [the isolated test setup](checkout-sync-assessment.md#repeat-the-checks). The live suite recreates `ezpos_stage_cloud`, `ezpos_stage_lan` and `ezpos_stage_lan_b` on the disposable PostgreSQL server and uses ports 3100, 3200 and 3201. The second shop uses a synthetic machine UUID, real cloud-issued credentials, its own database, an independent server and a paired counter. Both shops ran on one Windows host.

| Acceptance case | Evidence |
|---|---|
| P05.A1 · Cursor race | [Cloud API](../../ezPosBackend/src/test/lanSync.integration.test.ts) changed one product and deleted another after page zero. The lost page replayed identically. The next cut delivered both changes and a later cut kept the deleted row absent. [Shop tests](../../ezPosBackend/src/test/stockRevision.integration.test.ts) covered missing and corrupt pages, expired publications, rollback, racing writers and 201 pending receipts. |
| P05.A2 · Identity | [Live topology](../../ezPosBackend/src/test/crossMode.integration.test.ts) created customer 50000 independently in both shops, checked different UUIDs, each sale's branch and customer, the original receipt and the cloud invoice. An unrelated sale cleared while its neighbor waited for a customer. |
| P05.A3 · Worker restart | A second runtime was refused, the active server was forcibly stopped, and its replacement recovered committed work. The HTTP replay test delivered 1,000 customer events with stale leases, repeated replies, reordered results and lost acknowledgements. A restored shop reconciled old sale markers without creating more sales or changing cloud stock. |

### Test record

| Run | Result |
|---|---|
| Web POS full test suite | 652 passed across 129 files. The receipt history test now mocks its own conflict request and cleans up the manager session between tests. |
| Shared workspace checks | 7 passed |
| API checkout, sync and regression selection | 147 passed across 16 files |
| Optional receipt writer on a disposable database | 21 passed |
| Live cloud and two shop databases with the draft writer enabled | 31 passed before the final cash and store-work status refinements |
| Live cloud and two shop databases with default settings and no draft table | 31 passed on the final code |
| Browser regression | 38 passed plus one competing-cart test across two API processes |
| Build checks | API build, POS typecheck, POS production build and Git whitespace check passed. Vite reported large chunks. |

### Release decision

Phase 05 acceptance passed in isolation. No production rollout, migration or expansion of the internal pilot was performed. The earlier container build check still requires a Docker runner. This rehearsal used three separate databases on one machine and does not measure a physical multi-site network or demonstrate hardware failover.
