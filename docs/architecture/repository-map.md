# Repository map and ownership

The [migration plan](implementation-plan.md) describes future destinations. This map describes the current A09 source tree. Owners below are engineering responsibilities. No GitHub team or reviewer account has been assigned.

## Application and package owners

| Owner | Source of truth | Consumers and change checks |
| --- | --- | --- |
| Shared contracts | `packages/contracts/src/checkout/v1.ts` | The API and web POS depend on the wire format. Keep old payload and error fixtures. |
| Register rules | `packages/pos-core/src/index.ts` | Web, Windows and Android consume portable pricing and register rules. Keep React, storage and platform APIs in the adapters. |
| API | `apps/api/src` and its Drizzle journal | Owns business, location and register authorization, trusted prices, transactions, outbox and replication. Test cloud and shop modes together. |
| Web register | `apps/web-pos/src/routes/AppRoutes.tsx` and `apps/web-pos/src/features` | Owns browser sessions, UI and offline cache. The Electron build consumes compiled POS output. Test the browser and packaged UI. |
| Windows | `apps/desktop/src/main`, `preload` and `shell` | Owns IPC, protected credentials and the SQLite journal. Preserve application ID and profile layout across upgrades. |
| Android | `apps/mobile/index.ts`, `app/App.tsx`, `src/features` and `src/platform` | Owns navigation, SecureStore and SQLite. Metro watches the local core package. Check Android export separately from APK acceptance. |
| Website | `apps/website` | Marketing, billing portal and SaaS admin. The API guide generators and download builders also write website public files. Recheck the three browser engines and the reviewed guide edition. |
| Storefront | `apps/storefront` | Hosted tenant rendering and customer checkout. Preserve renderer authorization, domain selection and merchant fixture paths. |
| Hardware bridge | `apps/hardware-bridge` | Owns adapters and the distribution builder targeting API downloads. Only mock adapters are in scope. |
| Local-server packaging | `infrastructure/local-server` | Owns Windows service staging and release checks. Preserve installed `ezPosBackend`, `ezPosLocalServer`, `pos/dist` and `bridge` paths. |

The root manifest and lock cover the two shared packages, API and POS. The other six lockfiles belong to desktop, mobile, website, storefront, bridge and the Next.js example. A root install runs `scripts/prepare-workspaces.mjs`. It builds the shared packages before client compilation. Keep the independent React and Expo dependencies in their own install roots.

## Operational and historical paths

| Class | Paths | Owner and handling |
| --- | --- | --- |
| Build and verification | `.github/workflows`, `scripts/`, `.dockerignore`, `.gitattributes` | Platform engineering owns CI, root build inputs, PDF binary treatment, deployment guards and evidence verifiers. Check generated and installed paths separately. |
| Hosting | `docker-compose.yml`, `docker-compose.staging.yml`, `infrastructure/caddy/`, `infrastructure/minio/`, `infrastructure/nginx/` | Operations owns Compose context, storage volumes and routing. Caddy is the current edge. Edge Nginx is the rollback reference. The POS image has its own Nginx configuration. |
| Environment | `.env.production.example`, `.gitignore` | Operations maintains placeholders and ignore rules. Keep actual secrets outside Git. An ignored file can still be read by an overly broad build context. |
| Guides and examples | `README.md`, `docs/`, `examples/` | Documentation owners maintain [the index](../index.md), generated guides and runnable examples. Preserve reviewed source fingerprints. |
| Generated output | `node_modules/`, `dist/`, `build/`, `.next/`, `db-migrate.log` | Build owners regenerate dependencies and outputs in disposable copies. Preserve logs that are part of a run record. |
| Editor and planning | `.vscode/`, `.zcode/plans/` | Local editor configuration and the tracked historical storefront plan have different retention requirements. Keep the plan and its [index entry](../index.md#plans-and-implementation-history). |
| Persistent data | PostgreSQL, MinIO, browser profiles, Electron user data and Android storage | Operations and register owners protect stores, profiles, keys and journals. Reversal must not erase pending work. |
| Evidence | `EZPOS_QA_EVIDENCE/`, historical reports, restricted backups and the separate demo | Release owner preserves originals and hashes. New raw evidence belongs outside the source checkout. The demo is never a test fixture. |

## Follow a sale

1. [Application routes](../../apps/web-pos/src/routes/AppRoutes.tsx) import the [register routes](../../apps/web-pos/src/features/pos/routes.tsx). The register at `/` checks `pos.view` and selling mode before loading the page. The public `/payment/return` route relies on server verification.
2. The browser prepares checkout through the shared rules. Its [offline adapter](../../apps/web-pos/src/features/pos/offline/db.ts) uses `ezpos-offline` IndexedDB version 4. The Windows and Android readers have independent journals. Android uses `ezpos-counts.db`. Preserve the original operation key, cashier, terminal and destination on replay.
3. The API authenticates the caller and scopes access to the business and branch. Device route adapters also check installation, grants and session authority. The [Android adapter](../../apps/api/src/modules/auth/androidCheckout.ts) calls sales. Sales currently calls back into pricing, pack and stock policies under auth. A06 owns this dependency.
4. [Sale creation](../../apps/api/src/modules/sales/sales.service.ts) runs checkout coordination and a single database transaction. It verifies trusted values and records the sale, stock, tenders, register effects and audit data. When enabled, sync capture and device receipt commitment participate in this transaction.
5. Receipt rendering follows the commit. A retry with the original key must return the recorded outcome. Keep the queue visible through uncertain responses. The [drill matrix](../multi-terminal/rc38-failure-drills.md) identifies the replay, restart, concurrency and storage cases.

## Reproduce the dependency inventory

After the root install, run `node scripts/check-boundaries.mjs --report` from the root. The JSON includes the incoming revision's backend and POS inventories by domain with runtime and type-only targets. See [the A01 measurements](a01-a03.md) for the initial comparison.

The scanner follows literal imports, exports, type queries, lazy imports and CommonJS calls. It resolves relative paths, configured source aliases and application package names. It excludes test callers from the runtime graph. A runtime cycle means a target domain has a route back to the importing domain. It does not prove that initialization fails. Computed paths, generated bundles and deployed paths require separate tests.

Use `npm run test:shared` before review. A private POS import, native deep import or backend runtime cycle must match its own exact exception. Remove an exception with its last caller. A duplicate, stale or unmatched entry fails. Treat any proposed exception addition as a separate architecture decision. Cross-application source imports are rejected outright.
