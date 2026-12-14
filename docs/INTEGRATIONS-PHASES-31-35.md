# Integrations · Local acceptance for phases 31–35

14 December 2026 · Local fixtures only · No deployment

**Decision** · Keep provider and human acceptance open. Local tests use synthetic businesses on loopback. The configured development database was left unchanged, including previously pending migrations 0226–0229. These phases add no schema migration.

## 31 · Commercial website starters

The [Next.js shop](../examples/nextjs-storefront/README.md) includes a single sample product, quantity selection, API pricing, cash on delivery, retry and order tracking. An interrupted confirmation keeps its checkout reference in tab storage until the API confirms or rejects the cart. The server validates order receipt signatures. The demonstration accepts only loopback browser origins. The [PHP and Laravel example](../examples/php-storefront/README.md) previews the same checkout from a terminal. The Laravel option uses the Illuminate 12 HTTP facade with Composer dependencies.

- The compiled store passed a 360px Chromium journey including a lost successful response and reload. The two-unit cart reduced stock from ten to eight exactly once. A forged receipt, a cross-origin request and an out-of-range quantity were rejected. The rendered page and tracking response excluded the secret.
- PHP and Laravel each created and replayed a separate sample order. PHP 8.4 ran locally. Composer dependency installation used PHP WebAssembly in an isolated directory because the native OpenSSL extension was unavailable.
- The explorer generated 88 previews and clipboard copies. All 16 sandbox operations ran separately in Node.js, Next.js server conditions, PHP and Laravel, for 64 executions. The runner filled in earlier order IDs, matching quote proofs and distinct checkout references. Six routes in four languages remain intentionally blocked outside isolated staging. The Next.js storefront itself ran in a compiled Next.js server.
- The two ZIP downloads use explicit manifests and byte comparisons. The archives exclude local environment files, installed dependencies and caches.

## 32 · WooCommerce reliability

The [WooCommerce lab](INTEGRATIONS-WOO-LAB.md) used WordPress 7.2, WooCommerce 11.3.2 and SQLite. The CLI bridge exercised the installed REST controllers. A test proxy handled authentication and webhook registration. Signed notifications came from the local harness. A dropped variation response was recovered without a duplicate listing. A two-unit order, duplicate event, availability export, cancellation and offline partial refund went through the exercise.

The POS now compares a linked order’s currency, total and quantities by product and variation against the recorded sale. A conflicting update is routed to review without changing the original hold. Matching data can clear the conflict. The integration suite passed 12 tests with the WordPress lab enabled. Another ten tests covered customer sync and fulfillment, including partial delivery, returns and refunds.

## 33 · Operations

See the [English and Bangla guide](INTEGRATIONS-OPERATIONS.md). Refresh runs while the page is visible, with one-minute, five-minute and manual settings. These are in-page alerts. The branch-scoped snapshot includes seven days of success and error counts with recent incident IDs. The report intentionally omits log text, keys, URLs, staff identifiers and customer data. Existing queue permissions continue to control retries.

Thirty backend tests passed. The mobile browser exercised an interrupted refresh, stale warning, disabled report, recovery, payment filtering and diagnostic field checks. Reports display log counts, including retries, rather than unique orders.

## 34 · Reconciliation and recovery

The nightly payment comparison revalidates successful website captures with the original merchant account when the reference matches. It checks amount, currency, transaction and bank references and risk. This adds a read to the provider for those sessions. The comparison flags mismatched payment or refund statement lines already associated with a sale. Unassigned lines still require Finance review. There is no automatic correction.

- Fifty-three payment, settlement, ledger, scheduler and channel checks passed. Tests covered a provider interruption, changed amount, malformed risk, bank reference mismatch and a disconnected client in an uncommitted transaction. No second receipt or refund was inserted.
- A second, isolated PostgreSQL 18 cluster was restarted after a current-cycle nightly job was staged with an expired worker lease. Two new workers competed for the job and another worker ran afterward. One report completed and one success log was recorded. A repeat scheduler call queued zero duplicates. The site used a synthetic empty ledger. Separate tests exercised two Dhaka business days and a store with deliberate drift. This did not observe an unattended 02:00 run with a real gateway.

The [extended mixed test](INTEGRATIONS-LOAD-34.json) ran 30 rounds with 24 concurrent clients. Of 15,600 requests, 2,400 checkouts succeeded, 600 met the expected stock conflict, and 2,400 retries returned the original orders. The rest were reads and quotes. Duplicate sales were zero. Round checkout p95 varied from 479 to 1,822 ms. Active time was 242.7 seconds, with peak process RSS of 704 MiB. Other regressions, type checking and a second test database shared the host. This is a short local stress test. A multi-hour soak on representative hardware and provider latency measurements remain open.

## 35 · Acceptance

| Check | Local evidence |
| --- | --- |
| Backend regressions | 366 passed across 32 suites and standalone checks. Zero failures, cancellations or skips. |
| Website regressions | 54 passed across nine test files |
| Static analysis | TypeScript passed for the backend, dashboard and sample shop. Targeted website lint and whitespace checks passed. |
| Store permissions | Confirmed assigned-store visibility, separate access to audit history and immediate rejection after membership suspension. |
| Automated merchant journey | Local Express, PostgreSQL, Chromium, mobile dashboard, sandbox API calls, checkout settings, credentials and queue review. All eight pilot checks passed, including a separate 1,560-request replay and stock test. |
| Browser accessibility | No violations or unresolved checks in seven axe scans using WCAG A and AA tags through 2.2. These sampled the mobile store history, Bangla review and setup, API explorer, and three sample checkout states. Keyboard actions included setup and report download. |
| Distribution | Both manifests matched the unpacked files. The extracted Next.js starter passed a clean offline install and compiled build. The PHP entry point passed syntax validation. |
| Readiness | `review_required` on the deliberate failure fixtures. No pending or changed channel migrations and no missing required indexes in the disposable database. Both read-only SQL reports completed. |

The read-only inventory of the final synthetic database found 130 connected test records, six incomplete WooCommerce setups, 42 missing merchant configurations, 130 missing current clean nightly results and 180 queue items requiring review. Tests create new businesses, deliberately fail jobs and simulate past business days. These figures do not describe real merchants. Public HTTPS delivery and real payment credentials were intentionally absent.

The phase counts overlap. Do not sum them to estimate unique tests. The checks use curated integration suites and focused browser journeys. They cannot certify WCAG conformance or replace independent merchant sessions. The first accessibility pass could not determine contrast on a clipped report paragraph. Removing the nested scroll region on small screens and short lists resolved the finding. The backend compiler needed a larger Node heap on this host. A loopback reset under memory pressure was retested with fresh test connections and a separate type check.

### Repeat locally

Use the disposable environment in the [local pilot guide](INTEGRATIONS-PHASES-20-25.md). Use a new database for each independent rehearsal. Avoid production environment files and never point these scripts at a merchant store. Run backend commands from the ezPosBackend directory.

1. Install the Next.js sample with `npm ci` and run `npm run build` in [the sample folder](../examples/nextjs-storefront). Install the PHP dependencies with `composer install` in [the PHP folder](../examples/php-storefront). Use PHP CLI with cURL and include it on PATH.
2. Run `node scripts/channel-starters.mjs --check`. If you intentionally edited a starter, omit `--check` once to rebuild the ZIP files, then check them again.
3. Run `node --import tsx scripts/channel-starters-check.mjs --php --laravel`. This creates a fresh sandbox identity. It resets only that identity between languages.
4. Follow the [WooCommerce lab](INTEGRATIONS-WOO-LAB.md) for the WordPress controller checks.
5. Use `node --import tsx scripts/channel-restart-check.mjs prepare` in an independent test cluster. Restart that disposable PostgreSQL server, then run `node --import tsx scripts/channel-restart-check.mjs verify SITE_ID` with the printed numeric site ID. Complete both steps in the same Dhaka business day.
6. Run `node scripts/channel-local-pilot.mjs` in a dedicated test database. To repeat the extended workload, set CHANNEL_LOAD_ROUNDS to 30 and CHANNEL_LOAD_CONCURRENCY to 24 for that command. Do not compare unrelated machines using these figures.
7. Run `node scripts/channel-readiness.mjs` with read-only database credentials for the environment under review. Exit code 2 means additional review is needed.

## Outstanding acceptance

- Verify real WooCommerce REST credentials, order hooks over public HTTPS, product images, the merchant's database configuration, extensions and courier events.
- Use a sandbox merchant account for SSLCommerz callbacks, late captures, actual settlement statements and refunds. Confirm the original merchant and bank references and monitor request volume for the additional validator reads.
- Observe an uninterrupted nightly run with actual provider records. Resolve unlinked statement entries, missing clean reports and uncertain jobs before considering rollout.
- Run the [merchant pilot](INTEGRATIONS-PILOT.md) with five English-speaking and five Bangla-speaking participants. Automated walkthroughs do not count toward that sign-off.
- Confirm migration timing, restore procedures, capacity limits and monitoring in the intended environment. No site, service, credentials or database migrations were deployed. Both disposable PostgreSQL servers were stopped after verification.
