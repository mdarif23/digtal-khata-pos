# ezPos Local Server (LAN mode)

A Windows store server runs ezPosBackend against a dedicated local PostgreSQL database.
Serve the POS separately over HTTPS and proxy the same origin’s `/api` to this backend.
Cashiers can sell during a WAN outage while the store server, staff grant, PC and stock budget remain valid.
New installations start paused. Read [the deployment checklist](DEPLOYMENT.md) before use.

> **Deployment hold.** See [the release checklist](DEPLOYMENT.md) before any pairing, upgrade or recovery. Existing LAN stores require review.

> **Physical hardware qualification is pending.** The backend
> was exercised in isolated Windows tests. Verify service registration, startup,
> recovery, printers and drawers on each supported hardware configuration.

## Architecture in one paragraph

Use `EZPOS_RUNTIME=store` for the local process and `EZPOS_RUNTIME=cloud` for the central service.
A store runs only the selected POS routes and sync worker. The worker uses a Windows account-protected
credential in `store_runtime` and keeps an exclusive database session lock. Pausing sync places
the store in recovery. A single branch has one server generation. The browser PC, staff session
and attached bridge each have separate credentials. Existing LAN credentials require migration review.

## Data flows

See the [checkout sync assessment](../../docs/multi-terminal/checkout-sync-assessment.md) and [ownership decisions](../../docs/multi-terminal/checkout-ownership.md) before rollout. To hold stock replacement while preserving uploads, set `EZPOS_STOCK_REFRESH_PAUSED=true` and restart. The combined revision also holds catalog and customer downloads. Keep the full recovery switch for uncertain store ownership or unsafe local balances.

| Direction | What | How |
|---|---|---|
| Pull (every sweep) | one location, active assigned users and owners, roles, plans and settings | v2 bootstrap, no cloud password hashes or platform roles |
| Managed pull | catalog, customers, assigned stock and movement evidence | Stage and verify pages from `POST /api/sync/revisions`. Recheck branch backlog and revision under write locks before applying. |
| Legacy compatibility only | catalog and customer deltas plus initial stock | Seed stock once on an empty database. Never use this path as a fallback after managed delivery fails. |
| Push | locally created customers, including those with no sale | A stable UUID identifies the same customer even when the local and cloud numeric IDs differ. |
| Push | POS and browser-replayed store sales | The local transaction writes a versioned event. The sender waits for the customer receipt when needed. The cloud records an acknowledgement in the same transaction as its business change. |

## Delivery and cutover

See [the release procedure](DEPLOYMENT.md) and [the read-only delivery report](delivery-review.sql).
New installations use `EZPOS_EVENT_SENDER=auto`. Populated stores upgraded from Phase 02 start in shadow mode.
The store keeps new records while delivery is on hold. Existing records use lookup only.
Keep a single writer. A lost acknowledgement is retried with the original event ID.
Reconcile a review item using both invoice numbers and the event ID. Never generate a new key for a retry.

## Windows installation

See [the deployment checklist](DEPLOYMENT.md). Setup only supports new installations.
The service data directory defaults to `%USERPROFILE%\.ezpos-local`.
A Windows service must use the same `EZPOS_LOCAL_DATA_DIR` and working directory
as the reviewed install. The server entry point is `ezPosBackend/dist/src/server.js`.

## Access and recovery

- Use Hardware settings to issue single-use codes. Enter the server code with `node infrastructure/local-server/pair.mjs` from the repository root. Check the branch before confirming.
- Set up staff under `/?store-login`. The cloud supplies eligibility and identity. The separate password stays local. Access expires after 24 hours. Grants are replaced on sync and changed sessions expire.
- Use a PC code on the target browser and a separate bridge pairing code on Windows. Switch cashiers by signing out. A shared browser retains only its station assignment across shifts.
- Stop checkout when recovery is shown. Keep all original databases, browser queues, keys and device configuration for reconciliation. Cloud revocation can only reach a disconnected server on reconnection. Isolate the previous host before replacement.

## Known limitations (Phase 2 scope decisions)

- **Invoice numbers differ per server.** The LAN receipt shows the local
  number; the cloud replica carries the cloud's canonical number. The
  idempotency key links them; the acknowledgement stores both references.
  The audit entry records counter, shift, business date and generation.
- **Purchases and receiving** do not synchronize. Stock refresh is suspended.
  Reconcile changes before using the LAN store. Credit sales are paused.
- **Refunds and exchanges** are outside the store write surface. Drawer sessions remain local.
- **Tracked items and weighted stock** are excluded from the initial budget. New receipts and replenishment need a separate reconciliation process.
- **Browser offline fallback** is disabled for new store sales if the local server itself cannot be reached. Preserve any existing queues for reconciliation.
- **Hard-deleted products are invisible to the catalog delta** — use the
  force-full-refresh (since=0) after destructive catalog operations.
- **Service accounts** must match the enrolling Windows account. Test an actual reboot and restore before deployment.
