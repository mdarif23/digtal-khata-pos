# Phase 19 · Integration audit and regression results

14 December 2026 · **Local checks passed. External acceptance remains open.**

[Rollout record](INTEGRATIONS-ROLLOUT.md) · [Merchant and developer guide](INTEGRATIONS-COMMERCE.md) · [Staging and recovery procedures](INTEGRATIONS-RELEASE-18.md)

## What merchants should see

| Situation | Behavior and recovery |
| --- | --- |
| An old cash-on-delivery order outlives its reservation | The order stays available for review. Confirmation checks the selected branch again. If a newer order holds the units, replenish or resolve the competing order first. |
| A counter sale competes with a website | The counter checks sellable batches as well as physical stock. Expired lots cannot cover another shopper’s reservation. Pending card and approved transfer quantities also count against available stock. |
| Stock was recounted after checkout | Confirmation stops before consuming stock if the shelf is short. Check the physical count and correct it through inventory before retrying. |
| An online assembly is confirmed | The service deducts each component from branch stock and its FIFO layers in the same transaction. Repeating confirmation does not consume another set. This does not expand the public API to unsupported assembly products. |
| An operator manages keys for selected branches | The dashboard key count and last use reflect the keys the operator can manage. Business-wide mode reviewers retain the impact information they need. |
| A website changes its payment return address | A retry cannot retrieve a link bound to the previous address. Check the original payment with the merchant before initiating anything else. For older sessions without a stored origin, a change to site settings since initiation also blocks reuse. Existing links already issued to shoppers may still be active at the provider. |
| A merchant connects WooCommerce | Confirm the business, store, HTTPS address and fulfillment branch. The confirmation omits credentials. Cancel the form to discard them. Confirming clears both password fields before the request. For an unknown outcome, retain the reference and check activity before repeating the action. |
| Sync needs attention | Open **Check sync activity** for the relevant store. English and Bangla labels identify the task and suggest a next step. Expand **Technical details** to inspect the original message. Check payment and refund records before retrying. |

## Verification

Five observed failures were reproduced before the repairs. They involved an expired order consuming another reservation, expired stock covering a hold, a stale component quantity, branch key totals and a cached checkout link. Additional cases covered a recount, repeat confirmation and a counter competing with two websites for the final two units.

| Check | Result |
| --- | --- |
| Backend | 275 passed, 0 failed, 0 skipped across 24 suites and standalone gateway contract tests. Covered modes, access, orders, payments, refunds, exchanges, fulfillment, WooCommerce, inventory, offline sales and workers. |
| Website | 54 tests passed across 9 files. Backend and website TypeScript checks passed. Targeted website lint passed. |
| Browser with simulated responses | English and Bangla at 360px, access expiry, mode review, tenant switch, cancellation, credential clearing, one connection submission after a simulated server error, receipt reference, failed activity fetch and recovery. |
| Chromium, Express and isolated PostgreSQL | Six verified operation receipts. Checked key lifecycle, cross-origin catalog, payment setup, sync summary, Node SDK, Postman templates and OpenAPI sandbox examples. |
| Local HTTP | Developer page, integrations page and OpenAPI document returned HTTP 200. The reference listed 22 paths. |
| Additional mixed load | 3 rounds at 16 concurrent clients, 1,560 requests, 240 accepted orders, 60 expected stock conflicts, 240 successful retries, 0 duplicate sales. Checkout p95 ranged from 333 to 450 ms across rounds. |

The load run used synthetic data on loopback, with no live WooCommerce or gateway traffic. It checks correctness under contention. Production latency and capacity remain unmeasured. See the [longer Phase 17 run](INTEGRATIONS-LOAD-17.json) for the previous baseline.

## Schema and release decision

The configured development database was inspected read-only. Migrations 0226–0229 were missing even though later integration entries were present. On an isolated PostgreSQL 18 cluster, the same gap was reproduced, filled using the normal migration runner and checked again. A second pass reported the database up to date. The configured development database was left unchanged.

| Migration | What to verify |
| --- | --- |
| 0226 | The pg_trgm extension and four catalog indexes are available. |
| 0227 | The receipt payment lookup index is ready. |
| 0228 | Both history search indexes are ready after 0226. |
| 0229 | New sale payment dates default to UTC. Historical dates are left untouched. |

From ezPosBackend, run `node scripts/channel-readiness.mjs` against the intended database using a read-only account. The report checks migration hashes for 0226–0235, the extension, index readiness on the expected tables and the timestamp default. It continues to report channel health when only these earlier migrations are missing. Exit code 2 means review is required. The isolated database passed the schema checks. Synthetic merchants and simulated provider settings still trigger release warnings.

**Next release step** is a staging rehearsal. Confirm a restorable backup, extension permissions and the write impact of index creation on representative tables. Keep the credential encryption key stable. Use an isolated WooCommerce shop, a public HTTPS callback, SSLCommerz sandbox credentials and a courier test account. Check two branches, duplicate webhooks, partial shipments, refunds and a complete nightly reconciliation cycle. Compare invoices, stock and provider records before a merchant pilot.

The configured development environment has no connected shop, explicit integration encryption key or public HTTPS callback and uses a simulated gateway. No external provider acceptance, live payments, production migration or deployment was performed.
