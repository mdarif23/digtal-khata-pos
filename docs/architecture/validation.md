# Architecture migration validation guide

Use this with the [A01–A10 implementation plan](implementation-plan.md). These are procedures for future runs. A checklist or a historical result does not establish a pass on a new revision.

## Preflight

1. Use a clean short-path checkout at the selected revision. Record `git rev-parse HEAD`, `git status --short --branch`, platform, Node, npm, database, browser, SDK and build-tool versions. Review the [CI workflow](../../.github/workflows/ci.yml) at that revision. Examples below use the original paths and PowerShell. Update them in the same batch as each source move.
2. Reserve independent ports and work directories. Use a **new disposable PostgreSQL cluster** on `127.0.0.1` with an explicit port and database `ezpos_test`. Verify cluster ownership before any migration. The paired-server tests recreate stage databases. A matching database name alone is insufficient. Never point tests at the demo, a user profile, a shared cluster or a backup.
3. Use synthetic businesses, products, staff, permissions, keys and payments. Disable external jobs, live providers and outgoing email. Keep secrets out of logs. Allocate separate clusters to concurrent database writers or run them sequentially. Never reuse an existing server on a busy port.
4. Install from the matching locks. The root covers the API, POS and two packages. Website, storefront, desktop, mobile, bridge and the Next.js example have independent locks. The original jobs use Node 22. Desktop and Android CI use Node 24 for SQLite, TypeScript stripping and the Electron build target. Run builds in separate trees when they produce the same files. Stop on a nonzero exit code.

## Core and web

Run from the root. Set `PUPPETEER_SKIP_DOWNLOAD=true` for installs where the browser will be provisioned separately.

```powershell
npm ci
node --test scripts/check-docs.test.mjs
node scripts/check-docs.mjs
npm run test:shared
node scripts/check-boundaries.mjs --report
npm run typecheck -w pos
npm test -w pos
npm run build
```

- [ ] Confirm `npm run test:shared` builds both packages and runs `npm run check:consumer` against their declarations. Check package boundaries and singleton runtimes. Compare exceptions by exact source and target. A stable count can hide a new violation.
- [ ] In web features, use named exports at the feature root or a flat `public/<topic>.ts` entry. Keep route trees out of reusable modules. Include lazy imports, test mocks and type imports in boundary checks. Compare the directed runtime targets for each feature, including any new reverse dependency, against the previous report.
- [ ] Check route navigation, lazy chunks and offline shell references. Confirm every referenced file exists exactly once. Compare bytes, cache refresh and startup behavior with A01. A changed filename or asset count alone does not prove a regression.

## API

Run from `apps/api` with a lab-only `DATABASE_URL`, synthetic `AUTH_JWT_SECRET`, `AUTH_RATE_LIMIT_MAX=10000`, `NODE_ENV=test`, `JOBS_ENABLED=false` and `PAYMENT_PROVIDER=mock`. Use the fixture definitions in the CI backend job.

1. Run `npx tsc --noEmit` then `npm run db:migrate`. On the disposable cluster only, load each `drafts/<name>-pilot.sql` with `psql -X -v ON_ERROR_STOP=1` against the verified target, in this order.

   ```text
   native-register → native-trade → native-customer-payments → native-stock
   → native-office → native-baskets → android-counter → android-offline
   → native-tenders → native-displays
   ```

2. Set `INTEGRATION_TESTS=1` in the test process. Run the focused suite below, then `npm test` on equivalent fresh fixtures. Inspect skip reasons. Exercise the additional `EZPOS_SQLITE_DRILL=1` profile with mobile prerequisites installed.

   ```powershell
   node --import tsx --test --test-force-exit --test-concurrency=1 src/test/deviceSessions.integration.test.ts src/test/saleVoid.integration.test.ts src/test/salesUom.integration.test.ts src/test/pricingOverride.integration.test.ts src/test/offlineReplay.integration.test.ts
   ```

3. Rehearse optional operation receipts separately. Apply `drafts/offline-operation-receipts.sql` atomically following CI. Set `EZPOS_OPERATION_RECEIPTS=write` only for that run. Run the following with the topology ports available.

   ```powershell
   node --import tsx --test --test-force-exit --test-concurrency=1 src/test/offlineTerminal.integration.test.ts src/test/crossMode.integration.test.ts
   ```

4. Check old and new client fixtures against equivalent database states. Compare response codes, totals in minor units, stock by batch or serial, per-tender postings, receipt identity and ledger balances. Reject cross-tenant access and unauthorized overrides. Never import pilot SQL into the production migration chain.

## Browser and supporting applications

- [ ] Install the matching Playwright browsers and ensure `psql` is available. Use an independently migrated loopback `E2E_DATABASE_URL`. Set `E2E_API_ORIGIN`, `E2E_POS_ORIGIN` and `E2E_WEBSITE_ORIGIN` to unused explicit loopback HTTP origins. Start with `E2E_POS_ONLY=1` and run the POS smoke suite from root.

  ```powershell
  npm run test:e2e -w pos -- pos-checkout.spec.ts queue-recovery.spec.ts products.spec.ts inventory-health.spec.ts
  ```

- [ ] Repeat against compiled API and web inputs using `E2E_API_BUILT=1` and `E2E_POS_BUILT=1`. Include lost response, reload, cash, split tender, basket edits, tracked stock, return and receipt history. Run the broader register, accessibility and merchant journeys with their actual supporting services and flags. Unset POS-only mode for website journeys.

For the A05 web suite, keep POS-only mode enabled with the compiled servers and the loopback settings above. Run this command from the root of a disposable checkout. Playwright sets a test-only session refresh limit for the shared loopback address. Override `REFRESH_RATE_LIMIT_MAX` explicitly when testing throttling itself.

```powershell
npm run test:e2e -w pos -- pos-checkout.spec.ts queue-recovery.spec.ts products.spec.ts inventory-health.spec.ts workflows.spec.ts core-pos-lifecycle.spec.ts core-pos-followup.spec.ts stock-transfers.spec.ts purchase-retry.spec.ts --workers=1 --timeout=90000
```

- [ ] For merchant performance tests, prepare the matching built POS preview in `apps/web-pos/node_modules/.cache/merchant-isolated` with the isolated API origin. Use `E2E_ISOLATED_PORTS=1` and `E2E_CORE_POS_LOAD=1` with `npm run test:merchant -w pos`. Check the [merchant configuration](../../apps/web-pos/playwright.merchant.config.ts) for port and server prerequisites. Compare the same dataset and concurrency over repeated runs. Report median and p95, error counts, queue drain and stock reconciliation. Set performance tolerances from A01 before refactoring.
- [ ] Website — install independently in [apps/website](../../apps/website), then run `npm run lint -- --max-warnings 0`, `npx next typegen`, `npx tsc --noEmit`, `npm test` and `npm run build` inside the app. Run `node qa/browser.mjs chromium`, then Firefox and WebKit using their lower-case engine names. Include `node qa/browser.mjs chromium --gallery`. These runs share ports 3197 and 3198 and can write screenshot evidence. Use disposable copies.
- [ ] Storefront — install from the [storefront lock](../../apps/storefront/package-lock.json). Use the same isolated base domain in the renderer build (`NEXT_PUBLIC_STOREFRONT_BASE_DOMAIN`) and API runtime (`STOREFRONT_BASE_DOMAIN`). Supply a matching synthetic renderer token, loopback API URL and a published test subdomain. Run `npx tsc --noEmit`, `npm test` and `npm run build` inside the app. Verify hosted purchase, tenant separation and stock reservation against the API.
- [ ] Bridge — run `npm run typecheck`, `npm test` and `npm run build` inside [apps/hardware-bridge](../../apps/hardware-bridge). Use mock adapters only. Inspect the distribution destination in the disposable tree.

## Native and packages

Build shared packages first. Run each platform's steps in order. Independent Windows and Android jobs can run in parallel. Run the cross-reader test in a combined checkout with both dependencies installed and the compiled desktop journal present.

```powershell
npm ci --prefix apps/desktop
npm run check --prefix apps/desktop
npm test --prefix apps/desktop
npm run build --prefix apps/desktop

npm ci --prefix apps/mobile
npm run check --prefix apps/mobile
npm test --prefix apps/mobile
npm run bundle --prefix apps/mobile -- --source-maps

node --experimental-strip-types --test scripts/allowance-conformance.test.mjs
```

For A04, inspect the unsigned Windows directory and the Expo export before any installer or APK rehearsal. Use a clean output directory and a shell without signing credentials. From the repository root after the builds above, run

```powershell
Push-Location apps/desktop
try {
  .\node_modules\.bin\electron-builder.cmd --win --x64 --dir --publish never
  if ($LASTEXITCODE) { throw "Windows directory build failed" }
} finally {
  Pop-Location
}
$maps = @(Get-ChildItem apps/mobile/dist/_expo/static/js/android -File -Filter '*.hbc.map')
if ($maps.Count -ne 1) { throw "Expected one Android export map" }
node scripts/check-rc-artifacts.mjs apps/desktop/dist/win-unpacked/resources/app.asar $maps[0].FullName
```

- [ ] Set `EXPO_PUBLIC_EZPOS_ORIGIN` to the trusted lab HTTPS endpoint before Android export and packaging. Verify its certificate validity before connecting. In the export map, check that shared core modules resolve from `packages/pos-core/dist` and React has a single entry. Keep generated Android inputs, credentials and build output out of Git.
- [ ] Windows x64 — use the project's NSIS configuration and brace-free temporary and build paths. Run `npm run installer:rc --prefix apps/desktop` without publishing. Inspect the extracted installer, preload isolation, offline assets, vault and journal recovery.
- [ ] Android — produce an actual emulator-compatible APK with matching source map using the recorded lab JDK, Android SDK and Expo build recipe. Check package ID, ABI, version code, lab signer, alignment and permissions. Test cold boot, offline sale, process interruption, reconnect and compatible return. Record Expo export and installed APK results separately.
- [ ] Run `node scripts/check-rc-artifacts.mjs <app.asar> <index.android.bundle.map>` with the paths to the matching candidate files. Record hashes and any packaging warnings. Keep emulator and application profiles separate from the personal demo.

## Settlement and recovery

- [ ] With the API fixtures and both native builds available, set `EZPOS_INTERNAL_PILOT=1` only for the test process and run `node --import tsx --test --test-force-exit --test-concurrency=1 src/test/internalPilot.integration.test.ts` from the API directory. Run handover and daily reconciliation separately. Verify the reference three-register case produces four distinct invoices, four units sold, BDT 400 cash and three balanced shifts. Only one cashier wins the last unit.
- [ ] Repeat [S01–S12](../multi-terminal/rc38-failure-drills.md) on new fixtures. Record a result for each drill. Cover partial upload, customer mapping, exhausted retries, stale stock, lost replies, repeated callbacks, switched register, last-unit races, expired allowance, reader recovery, storage interruption and catalog restart.
- [ ] Exercise the [approved disconnected limits](../multi-terminal/checkout-ownership.md#approved-disconnected-limits) at the boundary and immediately above it. BDT 2,000 per basket, BDT 10,000 pending per device and BDT 20,000 per branch remain the ceilings. Honor the earliest expiry including the four-hour limit. Restart cannot release a spent allocation. Test offline throttling and delayed acknowledgements.
- [ ] Measure [approved recovery objectives](../multi-terminal/phase-12-recovery-and-limits.md#approved-service-targets-for-the-initial-internal-pilot) through the first new acknowledged sale. Cloud must recover within 60 minutes and shop server within 30 minutes of interruption. Replacement register must recover within 60 minutes after reconciliation. Report reconciliation time separately. Require zero lost confirmed sales. Missing evidence keeps the affected register closed.

## Docs, paths and services

- [ ] Run the developer-guides CI job with Python 3.12 and its requirements. Include all three API generator checks, `node --test docs/developer/example.test.mjs`, `python docs/developer/test_library.py`, `python docs/developer/build.py`, `python docs/developer/inspect_pages.py` and `python docs/developer/build.py --check`. Review source fingerprint changes explicitly.
- [ ] Search old path literals in tracked files. Classify installed, historical and source references. Check relative Markdown links, generated downloads, Linux case sensitivity, Docker allowlists and root scripts from a clean install.
For A08, run `node scripts/check-compose-layout.mjs 974ff6a3` against the pre-move revision. Omit the revision for a shallow checkout. The script uses temporary Compose copies and synthetic settings. It accepts an absolute `EZPOS_COMPOSE_EXE` for a standalone Compose binary. Run `node scripts/check-storage-container.mjs --plan` for the configuration checks without starting containers. The separate `--run` policy exercise is opt-in on a GitHub-hosted Linux runner using the repository variable `EZPOS_TEST_MINIO=true`. It uses an internal network and temporary storage with no published ports.

- [ ] With a synthetic environment file, compare base and merged Compose definitions using `docker compose --env-file <lab-env> -p rc-layout-lab -f docker-compose.yml -f docker-compose.staging.yml config --quiet`. Omit the second file for base. Compare `config --services`, `config --volumes`, bindings and contexts. Do not start staging with its public bindings.
- [ ] Build from repository root with `docker build -f apps/api/Dockerfile -t ezpos-api:layout .` and `docker build -f apps/web-pos/Dockerfile -t ezpos-pos:layout .`. Check private files are absent. Exercise proxy and object storage with isolated hostnames and local ports only.
- [ ] Check `openssl version` in the test shell. The HTTPS fixture generates a temporary certificate. On Windows the Git installation may include OpenSSL under `usr/bin`. Add that directory to the test process PATH if needed. Run Windows local-server guard tests and verify the discovered file count is positive. Rehearse staging and restoration on synthetic copies for all affected roles.

  ```powershell
  $tests = Get-ChildItem infrastructure/local-server -Filter '*.test.mjs' | Select-Object -ExpandProperty FullName
  if (-not $tests) { throw "No service tests found" }
  node --test @tests
  ```

## CI and sign-off record

Check the original eight jobs and the new jobs from A03. Match the tested commit to the integrated candidate. With authorized GitHub access, use `gh run list --commit <sha> --json databaseId,headSha,status,conclusion` and `gh run watch <id> --exit-status`. Record pending or unavailable checks explicitly. Compare runtime and full dependency audits across all seven locks. Document new advisories and their disposition.

Copy this table for every phase or move batch. Keep raw private data out of the tracked summary.

| Field | Required entry |
| --- | --- |
| Identity | Phase, batch, parent and candidate revisions, owners, reviewer and date |
| Scope | Changed paths, contract implications and intentional old-path references |
| Environment | Tool versions, synthetic fixture ID and isolated run ID |
| Proof | Commands, pass/fail/skip counts, CI IDs, redacted results and evidence digests |
| Comparison | Baseline differences, exception count, performance and settlement outcomes |
| Reversal | Previous compatible revision, reversal rehearsal and recovery result |
| Decision | Pending, blocked or passed, next dependency, remaining issues and owner |
| Holds | Physical equipment deferred, production rollout on hold |

Keep a failed or missing critical check open. A later successful rerun must identify what changed. Do not count overlapping tests twice.
