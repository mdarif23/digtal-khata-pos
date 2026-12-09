# Inventory Health

Open **Inventory Health** from the POS navigation. The location selector applies to the dashboard, worklist, insights, alerts and trends. **All accessible locations** includes the branches available to the current account. A variant can have different movement statuses at different branches.

## Review current stock

| View | Use it to |
| --- | --- |
| Overview | See movement classifications, known inventory cost and capital tied up in dead stock. Select a category of stock to open its worklist. |
| Stock worklist | Search by product, variant, SKU or barcode. Filter by movement, category, brand or risk. Open a row for branch evidence and batches. CSV export uses the displayed scope and filters. |
| Insights | Inspect aging, excess supply, expiry, ABC contribution, score components and efficiency. Metrics with insufficient evidence appear as unavailable. |
| Action Center | Review recommendations, record decisions, assign work and inspect action history. |
| Stock balancing | Review 30-day coverage and suggested transfers between accessible branches. Confirm changes in the existing transfer form. |
| Alerts and Trends | Configure monitored conditions and review changes from captured inventory snapshots. |

Movement uses retained sales after refunds and the relevant fulfillment timestamp for online orders. Default slow, at-risk and dead thresholds are 30, 60 and 90 calendar days. Business and category rules can override the defaults. Grace periods, observed sales history and evidence gaps affect classification.

Known inventory cost uses remaining batches at landed cost. Committed and expired stock affect the quantity available for ordinary sale. Historical receipts without reliable lot evidence are shown as unknown. New transfers preserve source lot costs, acquisition and expiry dates, and serial assignments through partial receipts. Cost-free views continue to show quantities and operational risks.

Purchase warnings use the active branch and convert package quantities to base units. The existing purchase-entry workflow assigns a receiving branch at receipt. Incoming supply with no recorded branch stays out of branch projections. Warnings are advisory. Clearance and supplier-return handoffs use the existing Promotions and Purchase Return forms. A clearance promotion starts inactive, and applying a suggested return or transfer still requires confirmation in its operational form.

## Configure alerts and read trends

In **Alerts**, a user with settings access can choose the business conditions, thresholds and cooldown. All new conditions are off until enabled. Supported conditions include dead stock and rising dead stock capital, high-value slow stock, overstock, expiry, a declining score, probable store transfers and orders against excess stock. A purchase alert evaluates a saved order when the purchase workflow supplies a planning location.

The scheduler evaluates stock conditions at the daily capture. In-app notifications group changes of the same kind by branch, retaining the destination for transfer alerts. Unchanged conditions remain visible in the alert panel. A changed or recurring condition becomes eligible after its configured cooldown. Daily and weekly summaries are optional. The weekly summary can run on the first successful capture of the week. Email summaries are opt-in for the verified business owner and require a configured Resend provider.

**Trends** displays live captures grouped by each business's local calendar date. Days without a capture appear as gaps. The methodology version, capture timestamp and included branches are stored with the data. The chart offers 30, 90, 180 and 365 days. Branch counts are shown when viewing all accessible locations. A change in branch coverage can change totals. Business-wide 30-day turnover also requires a reconciled opening balance and ledger coverage.

## Permissions

| Operation | Required access |
| --- | --- |
| Read Inventory Health, alerts and trend quantities | `reports.inventory.view` and branch access |
| Read stock costs, clearance estimates or the cost-based score | `products.view_cost` |
| ABC by revenue | `reports.sales.view` |
| ABC by gross profit or COGS | `finance.profit.view` and `products.view_cost` |
| Whole-business ledger ratios | Business owner with finance and cost access |
| Export the worklist | Inventory report access and the existing exports entitlement |
| Change rules or alert settings | `settings.edit` and a subscription that permits writes |
| Change recommendation status or assignment | `inventory.health.recommendations.manage` and a subscription that permits writes |
| Open an operational action | The existing purchase, promotion or transfer permissions, branch access and applicable plan rules |

## Release verification

The backend release runs migrations `0131` through `0135`. Use the application migration command from the built backend image. Schedule `0135` during a low-write window for large inventories because PostgreSQL builds its indexes in the migration transaction. The migration runner stops if it cannot acquire a DDL lock within five seconds. After a lock timeout, confirm the blocker has cleared before retrying.

After deploying an approved release to staging, verify these scenarios with test accounts and disposable stock.

1. Check `/healthz`, then open Inventory Health as an owner, a branch-only employee and an employee without cost access.
2. Compare the branch worklist, variant details and exported CSV. Check a fully refunded sale, a partially refunded bundle and current reserved or expired stock.
3. Save a test recommendation and review its history. Verify the purchase, promotion and transfer forms respect the selected branch.
4. With background jobs enabled, verify one capture per local day and check the chart after the next capture. Enable a test expiry alert and check that repeated scans do not send it repeatedly.
5. Verify a staged release with email disabled. Check configured email delivery separately with an explicitly opted-in test owner.

The Phase 7 query check used PostgreSQL 18 with 50,000 sale lines across 400
variants. The scoped variant query returned identical facts, including bundled
component demand, and took 2.00 ms median database execution time compared
with 112.34 ms before the change. This fixture measures a single-variant query.

See the [deployment runbook](DEPLOYMENT.md) for the release sequence and recovery procedure.
