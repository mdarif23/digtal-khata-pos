# Procurement production readiness

Phase 8 protects reviewed purchase totals, preserves quotation and savings evidence during recovery, and hardens supplier email retries. Use this runbook with the [deployment runbook](DEPLOYMENT.md) when reviewing the procurement release.

## Release and rollback

1. Confirm that the target database has the procurement migration chain from `0146_supplier_catalog_foundation` through `0152_procurement_savings`. Phase 8 adds no migration. Apply any outstanding migrations only under the target environment's deployment approval.
2. Take a database-native backup and confirm its restore procedure. The application purchasing archive supports same-business additive recovery of receipt events, RFQ requests, supplier quotations, revisions, communication history, and savings baselines. It skips this evidence when copying to another business. Older archives lack these rows. Use the database-native backup for complete recovery, including supplier source data and settings outside the purchasing archive.
3. Roll out the backend and POS together. Review startup logs, verify authentication and location permissions, and check database health. Verify PDF rendering, job execution, and supplier-email configuration on the deployment host. The backend Dockerfile does not explicitly provision Linux Chromium or Bengali fonts. Check that the deployed image has a runnable Chromium and suitable fonts. Use `PUPPETEER_EXECUTABLE_PATH` if the browser is installed at a custom path.
4. Smoke-test as an authorized buyer and a restricted user. Verify the quotation list, PDF, offer comparison, explicit PO approval, purchase planning, and the supplier intelligence dashboard. Switch branches and confirm that records and actions follow the selected branch. Use controlled recipients when testing supplier communications. Confirm that WhatsApp preparation requires a separate user confirmation.
5. If a rollout fails, pause procurement writes and supplier communications while investigating. Roll back the application build against the existing schema under the standard release procedure. Preserve purchase history and approval snapshots. Use a database restore only for a data-recovery incident. Quiesce writes before a full application-package restore. Its preflight checks that the package contains the purchases, lines, receipts, and batches needed by live quotation links and savings baselines. The existing restore runs in stages, so the preflight depends on a stable dataset. Use selective restore to recover missing evidence alongside current purchasing data.

## Financial and operational checks

- RFQ and purchase-plan approvals reconcile stored purchase headers and line totals with the reviewed amounts to the currency cent after unit conversion. A mismatch rolls back the transaction. Review the selected unit and price before retrying.
- Record a savings baseline before receiving or adjusting a purchase. Receipt events, inventory batches, adjusted quantities and completed returns are checked under the purchase lock. Savings reporting compares eligible, matched single-line receipts in the same business, branch, and currency. Actual cost uses verified landed cost where required. Unverified, partial, unmatched, and legacy records can reduce coverage. Savings reporting creates no accounting entry.
- Quote pricing, demand and forecast inputs, lead times, and supplier scores guide the buyer's decision. Only an explicit approval creates a PO. Quote comparison requires matching base quantities and current offer terms.
- After any RFQ email attempt, review its recorded status before selecting **Resend RFQ email**. An in-flight attempt blocks a second send for five minutes. A provider timeout can leave delivery uncertain. Provider acceptance and user-confirmed WhatsApp sends are distinct history events.
- Payables are gated by ledger permissions. Verify them against the existing supplier ledger before investigating a report variance. A backup recovery preserves existing evidence with matching IDs and does not reconcile changes to their referenced business data.

## Verification and timing

Run backend and POS suites against disposable fixtures with outbound delivery disabled. The Phase 8 release rerun used Node.js 26 on Windows with a fresh PostgreSQL 18 database cloned from the previously migrated test schema. The deployment and CI configurations use Linux, Node.js 22, and PostgreSQL 16. The standard cloud and LAN topology suite creates two additional databases and runs the migration chain itself. Obtain migration approval before including its standard setup in a regression run.

The procurement integration checks exercised conflicting and repeated approvals, packaging precision, branch permissions, explicit email resend, and same-business restore. The built POS rendered Supplier Quotations, Purchase Planning, and Supplier Intelligence against the test database in Chromium. A request for quotation opened in its own branch and returned 404 in the other branch. The compiled backend passed `/healthz` in production mode and served an authenticated RFQ PDF using the default Puppeteer launcher with a configured local executable. The Linux image, live supplier delivery, and a live S3 round trip still require target-environment verification.

| Check | Result |
| --- | --- |
| Focused procurement integration | 16 passed |
| Backend regression, excluding cloud and LAN topology | 1,434 passed, 0 failed, and 1 skipped because no live object store was available. The corrected demand fixture passed in the full rerun. |
| POS regression | 485 passed across 92 files with a five-second Testing Library wait. The earlier run had five UI wait failures. |
| Build and type check | Backend and POS production builds passed. POS TypeScript reported the same 129 diagnostics as the baseline revision. |
| Cloud and LAN topology | Eight passed using the compiled backend and disposable schema clones. A local test copy replaced the automatic database and migration setup. |
| Drizzle migration history | Hashes for `0146`–`0152` matched the prior disposable database journal. The release rerun applied no migrations. |
| Dependency advisory audit | Pending. The approval reviewer blocked sending dependency names and versions to the public npm registry. |

From `ezPosBackend`, run the local benchmark with a loopback disposable database named `ezpos_test`. Pass the business, branch, active supplier, and purchasable variant IDs from a fixture.

```text
node --import tsx scripts/benchmark-procurement.ts <businessId> <locationId> <supplierId> <variantId>
```

The benchmark alternates the same serializable purchase write with and without reconciliation. Both runs roll back. It separately times the supplier dashboard with ledger and issue access. The observed sample used 40 warm executions per operation on local PostgreSQL.

| Operation | Median | 95th percentile |
| --- | ---: | ---: |
| Purchase write without reconciliation | 17.07 ms | 25.69 ms |
| Purchase write with reconciliation | 22.03 ms | 29.27 ms |
| Supplier dashboard | 55.54 ms | 69.15 ms |

These timings describe the fixture and local environment. Measure again with representative data volumes, concurrency, and deployment infrastructure before using them for capacity planning.
