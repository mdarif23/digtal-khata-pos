# Stock transfers and branch replenishment

Stock Transfers in the POS runs the request, approval, dispatch, receipt, and stock exception workflow. Inventory Health screens for branch imbalances. Advanced Demand Planning simulates a proposed transfer and can compare supplier offers for the same quantity and arrival window.

## Workflow

1. Create a draft between two active locations. Staff with access to the destination can also request replenishment from an active warehouse in the same business. A draft leaves stock unchanged.
2. A user with `inventory.transfer_approve` and source access approves quantities up to the requested amounts. Approval holds source stock. Eligible online order, POS card, offline terminal, and other transfer commitments reduce the quantity available for approval.
3. A user with source access can confirm a partial pick by batch or serial and record package details. The POS can export a packing list from the confirmed pick or its shipment. Dispatch revalidates the pick, decreases source on-hand, and opens an in-transit balance at the original lot costs. A destination on-hand balance changes on accepted receipt.
4. A user with destination access selects the shipment and records the actual quantities. The receiver can identify received serials and record damage, missing units, or goods confirmed back at source. Returning stock to the source requires access to both locations. Stock found expired at receipt enters non-sellable custody.
5. A user with both location assignments can cancel the unshipped balance and release the corresponding hold. Users with `inventory.approve_adjustment` and both assignments can recover confirmed sellable stock at either endpoint or write off an exception with a reason. Activated ledgers post a write-off to inventory shrinkage and inventory asset accounts.
6. For received goods, an approver with access to both locations can raise a linked reversal draft. Its allocation is limited to eligible inventory from lots received on the original transfer. A reversal uses the ordinary approval, dispatch, and receipt workflow and preserves the original movements.

The list shows outstanding transit units, overdue shipments, and open exceptions. An order with a received status can still have an open exception. Finance Overview reports on-hand batch value, transit value, and unresolved custody value. The three together are the operational value of inventory owned by the business.

## API contracts

All paths are relative to `/api/stock-transfers`. Use the caller’s authenticated business membership and the transfer’s saved location IDs. The read and recovery routes remain available to active members with the required permission after a subscription downgrade. Creating, approving, and dispatching require full access and a multi-location plan. Responses show acquisition costs to users with `products.view_cost`.

| Action | Path | Payload |
|---|---|---|
| Create draft | `POST /` | `fromLocationId`, `toLocationId`, and `items` with `variantId` and `quantity`. Optional `notes`, `warehouseRequest`, and `requestId`. |
| List warehouses | `GET /replenishment-warehouses?destinationId=…` | Returns eligible active warehouse names and IDs for the caller’s destination. |
| Approve | `POST /:transferId/authorize` | `items` with `itemId` and `quantity`. Omit `items` to approve all requested units. |
| Confirm pick | `POST /:transferId/pick` | `items` with `itemId`, `quantity`, and optional `batchId` or `serials`. Optional `packages`, `packageReference`, `shipmentWeight` in kilograms, and `notes`. |
| Dispatch | `POST /:transferId/ship` | `items` with `itemId` and `quantity`, an optional `expectedDate` in `YYYY-MM-DD`, `requestId`, and optional `pickId`. Omitted `items` defaults to the confirmed pick or remaining held units. |
| Receive | `POST /:transferId/receive` | `shipmentId`, `requestId`, and `items` with `itemId`, `quantity`, and `expectedReceived`. An item can include `receivedSerials`. Choose a shipment explicitly when several are open. |
| Record shortfalls | `POST /:transferId/receive` | Set `forceComplete` for the selected shipment, give a reason per short line, and include damaged or confirmed-returned quantities and disposition serials as applicable. |
| Cancel unshipped stock | `POST /:transferId/cancel` | Releases the remaining holds and preserves dispatched custody. |
| Write off | `POST /:transferId/exceptions/:exceptionId/write-off` | `reason` records the approved loss. |
| Recover stock | `POST /:transferId/exceptions/:exceptionId/recover` | `reason` and `target` of `source` or `destination`. The recovered units must still be sellable. |
| Create reversal | `POST /:transferId/reverse` | `reason`, optional `requestId`, and `items` with original `itemId` and received `quantity`. |
| Configure routes | `GET` and `PUT /lanes` | Configure lead days, cost estimates, quantity limits, scheduled drafts, optional `reservationHours`, and `autoReserve`. |
| Report performance | `GET /performance?from=YYYY-MM-DD&to=YYYY-MM-DD` | Summarizes transfers created during a business-local date range, up to 366 days. Cost and expense columns use the caller’s permissions. |
| Link expenses | `GET` and `POST /:transferId/expenses` | Get booked and paid totals, or link an existing operating expense by `expenseId`. |

Use a unique UUID for each create, reversal, dispatch, and receipt intent, then keep that UUID and payload for retries. Quantities are in base units unless a draft line supplies `uomConversionId`. The server resolves the conversion and records the amount and factor entered. Weight variants support three decimal places. Serialized and other whole-unit variants require integer base quantities. Older clients that omit request IDs lack retry protection across requests.

## Planning and accounting

Inventory Health uses observed demand to screen for surplus and shortage. Confirmed, dated supply is included within its review window. A forecast simulation separately projects daily demand, scheduled supply, transfer ETA, and expiry. Drafts and undated transfers are exposed as additional review evidence. They cannot prevent a predicted shortage. The allocator applies one budget per source and prioritizes earlier shortages, sharing limited stock proportionally among equally urgent destinations.

Simulations create no inventory reservations or financial postings. Configured routes can block transfers, cap a shipment, supply a default ETA, and provide cost estimates to authorized users. Staff who administer routes need access to both endpoints. Unconfigured routes use the manual workflow.

Schedule drafts per route with a maximum quantity. The scheduler processes at most one recommendation batch per route per business-local day and skips routes with an open draft. An approver can also opt in to automatic reservations for new scheduled drafts. The policy requires a hold duration and quantity cap. The job rechecks route limits, source availability, and the planner’s source safety floor under stock locks. A reservation failure leaves a draft for review. Disable automatic reservations or disable the route to stop new automated holds. Dispatch and receipt require staff confirmation.

For routes with a reservation duration, availability releases unshipped stock when the deadline passes. Picking and dispatch reject expired holds. The scheduler clears those holds and records an audit event while preserving shipment and receipt evidence. An unshipped draft can be approved again. For a partially dispatched transfer, create a fresh draft for units still needed after expiry. Existing approvals keep their stored deadlines when route settings change.

Dispatch and receipt keep the original lot cost layers and record no sale or purchase. An expense link attributes an already-booked operating expense without creating another posting. A write-off removes the resolved exception from operational value and posts a loss when the financial ledger is active.

Online order detail can check eligible locations for complete live reservations and move a pending, unpaid shipment order to a different authorized location. The original hold is released in the same transaction that creates the destination hold and records the order event. Pickup, paid, completed, and partially reserved orders stay on their existing fulfillment flow.

## Documents and performance

Open **Transfer documents** on an order to download a PDF or print a transfer request, order, picking list, packing list, dispatch note, goods receiving note, discrepancy report, or completion statement. The available documents follow recorded events. Dispatch documents include recorded lots and serials even when the shipment did not use a pick list. Users with communications permission can open an email draft or WhatsApp composer and attach the downloaded file. Opening a composer records no delivery outcome.

Open **Transfer performance** to compare routes across the dates you select. Staff reports require both route assignments. Completion excludes cancelled transfers. Approval runs from creation to first approval, picking from first approval to first pick, and dispatch from the first pick or approval to first shipment. Transit averages use shipments with fully accepted receipt evidence. On-time delivery uses the business-local arrival date and a recorded ETA. The discrepancy rate uses dispatched transfers. The loss rate uses dispatched base units and approved write-offs. Financial totals use linked expenses and recorded landed lot costs. Scheduled-draft completion is based on recorded outcomes. The report does not infer stockouts prevented or realized savings from a draft.

## Migration and verification

Apply migrations `0192` through `0201` with the repository migrator before starting the updated API. Existing shipped and partially received transfers still use their previous receipt evidence. Existing drafts require an approval with a real stock hold before dispatch, including drafts with an older authorization timestamp. Existing holds keep an open-ended deadline unless approved under a duration policy. Original lot evidence may be absent from legacy shipments created before lot provenance was introduced.

Verify release behavior against an isolated database named `ezpos_test`. Exercise approval contention, partial shipments, receipt retries, serial and batch provenance, cancellation, plan downgrade, cross-business access, and valued exception custody. Check that the operational valuation total agrees across a dispatch and an accepted receipt. Review existing custom transfer roles before rollout and grant `inventory.transfer_approve` only to users authorized to commit stock.

Run Playwright with dedicated loopback origins and the isolated database URL. The website test server writes into `.next/e2e` so it can run alongside the development server. Install the website’s locked dependencies before building or testing so the runtime and audit use the same Next.js version.

Run the complete backend suite with `INTEGRATION_TESTS=1` and an isolated `DATABASE_URL` ending in `/ezpos_test`. Supply a reachable test S3 endpoint, credentials, and media and backup buckets to exercise object-storage round trips. Use `npm run typecheck`, `npm test -- --maxWorkers 1`, and `npm run build` in the POS workspace. Schedule browser, backend, and build jobs separately on the same host. Scanner and dialog tests have short timing windows. The browser transfer case covers approval, picking, partial dispatch, and accepted receipt. The API integration suite additionally checks tracked lots, concurrency, idempotency, location scope, and reconciliation.
