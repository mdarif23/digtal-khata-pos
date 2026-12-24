# Phase 03 — Checkout in npm workspaces

15 December 2026 · Development · Container verification pending

The owner authorized Phase 03 after the [browser and synchronization checks](checkout-sync-assessment.md) and [internal pilot decision](checkout-ownership.md#approved-disconnected-limits). This change leaves the deployed web POS, offline limits, database journal, IndexedDB format and synchronization protocol alone. Native selling and production rollout remain disabled.

## Workspace and deployment

Run these commands from the repository root with Node 22 and npm. Install the website, storefront and hardware bridge separately as described in the [README](../../README.md).

```sh
npm ci
npm run test:shared
npm run typecheck -w pos
npm test -w pos
npm run build
docker build -f apps/api/Dockerfile -t ezpos-api:check .
docker build -f apps/web-pos/Dockerfile -t ezpos-pos:check .
```

The root lockfile covers `apps/api`, `apps/web-pos`, `@ezpos/contracts` and `@ezpos/pos-core`. Use `npm install -w pos <dependency>` or the corresponding workspace name to change dependencies. Keep the independent projects' own locks. The root install builds the shared packages. After editing shared source, run `npm run build:shared` or keep `npx tsc -b packages/contracts packages/pos-core --watch` running during development. The normal root build rebuilds shared code first.

Both Docker builds use the repository root. The allowlist in `.dockerignore` excludes environment files, local dependency trees and generated output. The API runtime installs the production API dependency tree and copies the compiled contract into its workspace location. The web image serves the built POS assets through nginx. The other Compose contexts stay independent. Windows service staging copies the compiled contract and Zod into the standalone service so the installed app needs no checkout or workspace links. See the [Windows build instructions](../../infrastructure/local-server/DEPLOYMENT.md).

## Checkout as the first feature

| Location | Responsibility |
|---|---|
| `packages/contracts/src/checkout/v1.ts` | Sale JSON request, success and error shapes. The API adapter also accepts legacy dates and coerces the input to a Date. |
| `packages/pos-core/src/checkout/` | Pure line prices, cart discounts, VAT, post-tax charges and conversion to whole packages. The server still resolves trusted prices, stock, permissions and payments. |
| `apps/web-pos/src/features/pos/index.ts` and `routes.tsx` | Public checkout and gateway return routes. The register retains its permission and business mode guards. |
| `apps/web-pos/src/features/pos/schemas/` | Web form validation and the pre-serialization model. Cashier input, Date values and web-only validation stay here. The adjacent test compares the wire payload and parsed server input. |
| `apps/web-pos/src/features/pos/hooks/useCartTotals.ts` | React form state, offline delivery fees and reconciliation with the API quote. |
| `apps/web-pos/src/features/pos/stores/` and `components/pos/` | Cart state and checkout UI. The old cart pricing module re-exports pure functions for existing callers. |

Import the shared packages by name. Both compile against the ES library with no browser or Node globals. The import checker parses TypeScript imports, re-exports and literal dynamic imports. Shared source may use its own files and contracts may use Zod. A feature may reference another feature through its public entry. The 309 pre-existing private import pairs in `scripts/existing-feature-imports.txt` are temporary exceptions. The check rejects new pairs and stale exceptions. Remove individual entries when migrating their callers. Purchase returns and customers stay in place until their next changes.

## Verification and rollback

The clean workspace was assembled from tracked and new source files, excluding local environments, installs and build artifacts. The [baseline test instructions](checkout-sync-assessment.md#repeat-the-checks) use disposable PostgreSQL databases and mock payments. The control transaction starts with 30 pens, sells a 12-pack and two singles for BDT 144, leaves 16 units, and returns the same invoice on replay. A malformed request must return the v1 error shape. The wire tests cover an offset date, fractional quantities, nullable fields and two different units for the same variant.

Local verification used Windows, Node 26.13.0, npm 11.7.0 and PostgreSQL 18.3. CI targets Node 22.

| Check | Observed on 15 December |
|---|---|
| P03.A1 · Local builds | Clean install and builds passed in the full working copy and with the source list restricted to the Docker inputs. All 375 entries in the offline manifest existed, including both lazy checkout routes. Production API dependencies loaded the shared contract and native modules. |
| P03.A1 · Container builds | Pending. This host has no Docker engine. The workspace CI job builds both images. The local install and build do not exercise Alpine, nginx or Docker layers. |
| P03.A1 · Independent apps | Website 54, storefront 19 and bridge 31 tests passed. All three built. All 19 local server checks passed. Windows staging produced server, counter and combined roles. The combined service loaded the contract, pg, sharp and Argon2 using the bundled runtime. No role was signed or installed. |
| P03.A2 · Imports | Seven shared tests passed, including negative import cases. Shared declaration checks and the single React, React DOM and Zod lockfile checks passed. |
| P03.A3 · Checkout | 142 backend regression tests and 30 live paired cloud and LAN checks passed. All 39 browser cases passed, including the two-process checkout. The compiled API also passed a repeat of all nine unit-of-measure cases. |
| Web POS | Type check and 652 tests passed. A finance CSV test timed out under concurrent load, passed in isolation at the default timeout, then passed with the full suite using `--maxWorkers=4 --minWorkers=1 --testTimeout=15000`. The committed test timeout is unchanged. |

Revert the root and app manifests, lockfile changes, shared packages, feature changes, staging scripts, CI and Docker inputs together. Reinstall using the previous app locks and redeploy the previous matched web and API builds. No database reversal or queue reset is needed. Preserve pending receipts and reconcile them before changing any terminal destination.
