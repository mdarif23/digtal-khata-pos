# Pricing operations and release verification

## Register and clearance

Confirm the active business and location before quoting. In Inventory Health, select the outlet and variant, enter the sale quantity and price, and review the lot expiry, expected revenue, and cost recovery. Add known selling costs to see an estimated contribution. For a below-floor scenario, open the register with an empty cart and add the clearance stock. For serial-tracked stock, pick the serials in the register and mark the line override as an inventory clearance price.

Review the refreshed register quote before taking payment. A marked clearance sale below the floor requires a reason and manager approval against the current quote. When the cart, stock cost, or pricing changes, obtain a fresh approval for the revised quote. Use online checkout for clearance. The base catalog price remains available for subsequent sales.

## Bulk changes, schedules, and history

1. Choose the active outlet before previewing an outlet-stocked bulk change. Inspect blocked rows, confirm the preview, and re-preview if it becomes stale.
2. Where approval is requested, have another authorized operator review the proposal and its reason. Check Price History after approval.
3. Schedule prices in the business timezone. Check the outlet, channel, and list before approval. A second authorized user approves a schedule. Check the status and notification after the planned activation and after expiry.
4. Restore a current, eligible history entry with a reason. Price restoration creates a new history and audit entry. If a newer price has superseded the entry or the old price fails the current floor, review the current catalog price before requesting a change.

## Report reconciliation

Compare the same business-local date range, outlet, and channel. Net merchandise sales exclude VAT and shipping. A refund enters on its own date, and a restocked item reverses its booked cost. Recorded contribution includes shipping income and recorded variable selling costs. In Financial Growth, use the displayed differences to reconcile operational totals with ledger postings for the same period.

## Local benchmark results

| Operation | Fixture | Median | Maximum |
|---|---|---:|---:|
| POS quote | 20 lines | 59 ms | 70 ms |
| POS cash sale commit | 20 lines | 318 ms | 399 ms |
| Bulk price preview | 500 of 2,000 variants | 51 ms | 63 ms |
| Online profitability summary | 20,000 orders | 415 ms | 451 ms |
| Scheduled activation | 100 targets, including fixture setup | 863 ms | 931 ms |

The earlier bulk preview took 3,001 ms median. The earlier report query was still running at 165 seconds. These results came from synthetic fixtures on the local PostgreSQL test instance.

## Release verification

- Confirm the migration journal and worker configuration in the approved environment. Pricing requires the existing price-list and price-schedule migrations. Obtain the release and migration approvals for that environment.
- Run the pricing integration and register checks against the isolated local test database. Include POS, storefront, WooCommerce, offline replay, approvals, schedule retries, refunds, and history restoration.
- Confirm the scheduled sweep is active and inspect activation, expiry, and failure notifications. Compare ledger postings, stock movements, and report totals on a transaction with VAT and a partial return.
- Run `node --import tsx scripts/benchmark-pricing.ts` from the backend with `DATABASE_URL` pointing to a migrated loopback `ezpos_test`. The benchmark writes a synthetic business fixture, including 2,000 catalog variants and 20,000 orders, to that test database. Repeat against equivalent local data and record median and maximum durations.
- To revert an individual price after release, use the authorized history restoration flow. For a code rollback, use the previously deployed build through the deployment runbook and review any pricing operations that ran before rollback.
