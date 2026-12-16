# Phase 04 — Offline operation receipts

15 December 2026 · Development and isolated rehearsal only

The [Phase 03 container builds](phase-03-workspaces.md) still need a Docker runner. The new receipt table is a [draft outside the Drizzle journal](../../ezPosBackend/drafts/offline-operation-receipts.sql). Review the schema and the [ownership decisions](checkout-ownership.md) before any deployment. No native checkout or pilot allowance is enabled by this work.

## Compatibility fixes

One bare legacy sale without a sale key created three BDT 60 receipts when the response was lost and two retries arrived. The API now uses the original queue ID when no sale key exists. A separate sale key, if present, remains unchanged. A transaction lock serializes requests sharing a business and operation ID. The legacy payload hash represented a Date as an empty object, so replay also compares the stored purchase timestamp, branch, cashier and terminal. Multiple historical matches, a missing original key or a different operation identity require review. Preserve the original entries and receipts.

Drawer and customer retries compare the underlying record before reporting a duplicate. Refunds reuse the existing refund request and payload check. UUID request keys remain unchanged. A legacy text key gets a deterministic UUID derived from the operation ID for the UUID-only refund column. A refund conflict without an exact match is a failed operation. These compatibility fixes work with the existing journal.

## Optional writer

The API accepts the existing unversioned requests and explicit version 1. The server constructs the receipt from the authenticated operation. No client-supplied scope overrides the authenticated context.

| Stored fields | Source and meaning |
|---|---|
| Business and operation ID | Composite primary key. One accepted action across all six device operation types. |
| Version, type and fingerprint | SHA-256 of canonical JSON over version, type, supplied recording time and payload. Wrapped and bare sale payloads normalize to the same shape. Dates serialize before hashing. |
| Location, terminal, source device and cashier | Verified request scope. The registered terminal represents a legacy browser device. It cannot attest the physical device. |
| Destination | The active server profile, with agent and generation for a paired shop. Same-address cloud replacement still needs separate identity verification. |
| Register session and dependencies | Resolved shift if present, plus references to a customer, drawer session or original sale as applicable. The existing shop event carries its actual customer event dependency. |
| Sequence, creation and acceptance times | Database intake sequence, never a commit cursor. Legacy requests without recording time use the sale date or server time. |
| Result | Original invoice, sale, session, customer, refund or review references as applicable. The table excludes raw request bodies and credentials. |

The API rechecks permissions before looking up a receipt. It rechecks the operation under a transaction lock before posting. Newly accepted sales, customer creations, drawer opens, movements, closes and refunds write the result in the same transaction as the underlying change. A changed payload, scope or type cannot replace an accepted result. Rejected work remains eligible for review. A replay can return the original applied result or an explicit duplicate with its original reference.

The shop keeps the existing immutable sale facts, including the item and unit snapshots, tender, discounts, tax, charges, original invoice and stock effects. The original browser key and sale UUID survive the second hop. Cloud acceptance uses the existing event inbox, validates receipt evidence against the financial posting, and maps the cloud ID back to the shop sale. The device table does not replace that inbox. The cash-only replication restrictions remain in force.

## Rehearsal and rollback

| Acceptance check | Observed evidence |
|---|---|
| P04.A1 · Lost response | A bare sale and concurrent retries in both supported payload shapes returned one sale ID, one invoice and one BDT 60 payment. Ten starting units became nine. Forcing the operation receipt insert to fail rolled the sale and stock change back. |
| P04.A2 · Conflict | Changing the amount, timestamp, key or terminal failed without another sale. Changed customer details, refund notes, cash movements and closing counts were rejected. An update to an accepted operation was refused. Reader-only mode returned a saved receipt and paused new work. |
| P04.A3 · Two hops | The browser-style operation posted through a real shop API and reached the cloud once. Both databases had the same operation key, origin UUID, receipt digest and shop invoice, one BDT 200 payment per database and a verified local-to-cloud sale mapping. A changed tender was rejected. No live payment provider or physical phone was used. |

The API build passed. The default mode passed 144 regression tests across 16 files. A separate run with the writer enabled passed all 21 terminal checks, including overlapping coverage. All 30 paired cloud and LAN checks passed with the writer enabled. All 39 browser cases passed, including the two-process test. The POS checkout selection passed 29 tests and the shared packages passed seven. Both applications now rebuild their shared dependencies before direct build and test commands, after a reused test installation exposed an outdated generated contract.

The restored synthetic baseline and the post-draft database matched across all eight measures.

| Sales | Sales total | Payments | Paid | Stock quantity | Accepted receipts | Register entries | Register amount |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 464 | 37,483.50 | 402 | 45,915.50 | 2,109.875 | 198 | 120 | 12,643.00 |

These aggregates compare two copies of mixed fixtures. Payments include other activity. They are not a single-day settlement.

For a repeat, use the [isolated test setup](checkout-sync-assessment.md#repeat-the-checks) and a restored disposable `ezpos_test`. Compare counts and sums before and after executing the draft in a single transaction. The CI rehearsal uses only its temporary PostgreSQL service. The paired suite creates and replaces its own `ezpos_stage_cloud` and `ezpos_stage_lan` databases on that test server.

| EZPOS_OPERATION_RECEIPTS | Behavior |
|---|---|
| `off` (default) | Existing installations without the draft table. |
| `write` | Requires the reviewed table. Read and persist accepted operations. Used here only on test databases. |
| `read` | Stop accepting new device work, preserve the queue and answer exact recorded retries. Use for a writer rollback. |

Before wider use, review the additive migration, agree on the supported reader window and validate the container builds. Do not backfill inferred matches from provisional invoice prefixes. For rollback after activation, switch all writers to `read`, keep compatible readers and reconcile pending work at its original destination. Do not switch back to `off` while recorded operations may replay. Keep the immutable rows, mappings and original invoice history.
