# ezPos commercial architecture implementation plan

**Status — A01–A09 passed hosted CI. The A10 software baseline is identified by the annotated Git tag `architecture-a10` once qualification passes.** See the [baseline](a01-a03.md), [A04 hosted results](a04.md#hosted-a04-verification), [A05 hosted results](a05.md#hosted-a05-verification), [A06 hosted results](a06.md#hosted-a06-verification), [A07 hosted results](a07.md#hosted-a07-verification), [A08 lab record](a08.md) and [repository map](repository-map.md). See the [A09 batch record](a09.md) for verified moves. The [A10 qualification record](a10.md) separates results for the hosted base from the corrected lab candidate. The original review used development commit `6d3c28657c19216371916952d40854b7f9782675`. This plan covers software work in an isolated lab. Physical acceptance, production signing, deployment and merchant rollout remain on hold.

The goal is to let a team change one business feature without accidentally changing another shop's stock, checkout results or recovery behavior. Keep one modular backend and the existing npm workspaces. Make dependencies explicit before changing where applications live.

## Delivery sequence

| Phase | Start after | Deliverable | Required checks in the [validation guide](validation.md) |
| --- | --- | --- | --- |
| A01 | Isolated environment confirmed | Reproducible baseline and dependency map | Baseline all applicable checks |
| A02 | A01 | Navigable docs and root, corrected operating instructions | Docs, paths |
| A03 | A02 | Automated boundary checks and native CI | Core, web, native, CI |
| A04 | A03 | Shared public interfaces used by both native clients | Core, web, API, native |
| A05 | A04 | Web features communicate through narrow interfaces | Core, web, browser, desktop build |
| A06 | A05 | Checkout policies separated from authentication | Core, API, browser, settlement, recovery |
| A07 | A06 | Windows and Android feature modules | Core, web, native, packages, settlement, recovery |
| A08 | A07 | Source infrastructure separated from installed layout | Paths, docs, services, recovery |
| A09 | A08 | Seven applications moved in independent batches | Paths, affected checks per move, full CI |
| A10 | A09 | Audited software candidate and rollback report | Entire guide on one revision |

Use three parallel sub-agents plus the coordinator, the maximum concurrency available for this plan. The three columns of assignments below are independent workstreams within each phase. The coordinator owns integration, conflict resolution, the phase record and final verification. An agent may prepare fixtures or review a later step early. Changes that rely on an unfinished interface wait for its tests to pass.

### Working agreement

1. The coordinator assigns a source revision, exact files, writable build directories, ports and test databases. Use separate clean worktrees or copies for concurrent builds. Preserve the original working tree, including any uncommitted website lockfile or release documents.
2. One writer per file. The coordinator controls root manifests, shared lockfiles, CI YAML, Compose, the exception list and shared path definitions. App owners propose their package changes with matching lockfile diffs. No concurrent installs into the same tree.
3. Agents return changed paths, test commands, results, skipped cases, remaining risks and a reversal procedure. A different agent reviews the riskiest change. The coordinator reruns integration checks on the combined revision.
4. Keep one reversible change per batch. Separate mechanical moves from business logic changes. A failed check stops dependent batches. Fix it or restore the previous wiring and rerun the same case. Preserve failed-run evidence. Pushing, releasing and deploying are separate actions.
5. Keep RC.39 backups, manifests, original QA evidence and the RC.40 demo untouched. The deleted RC.6 and retired profile originals remain unavailable. Preserve surviving records. Never use a cleanup script on evidence, installed profiles or journals.

## Proposed ownership and layout

| Destination | Current source and responsibility |
| --- | --- |
| `apps/api` | `apps/api` owns trusted authorization, tenant isolation, stock, payments and transaction commits |
| `apps/web-pos` | `pos` owns web routes, register UI, browser storage and offline shell |
| `apps/desktop` | The desktop app owns Electron main, preload, shell, device vault and SQLite adapters |
| `apps/mobile` | The mobile app owns Expo navigation, React Native UI, SecureStore and SQLite adapters |
| `apps/website` | The website owns marketing, customer portal and SaaS administration |
| `apps/storefront` | The storefront owns hosted shop rendering and customer purchasing |
| `apps/hardware-bridge` | The hardware bridge owns device adapters, simulated during this project |
| `packages/contracts`, `packages/pos-core` | Keep versioned wire schemas and portable business rules in their current packages |
| `infrastructure/` | Source for Caddy, rollback Nginx, MinIO and Windows local-server packaging |
| `docs/`, `examples/`, `scripts/` | Maintained guides, runnable integration examples and repository automation respectively |

Keep unit tests beside their owners. Keep application-specific browser and native tests with the application. Create a root `tests/` area only for scenarios that exercise multiple apps and lack an appropriate existing owner. Extract a client, UI library, design tokens or sync package only after identifying multiple consumers, an owner, a stable interface and parity tests. Keep React and platform storage out of portable business rules.

Use lower-case kebab-case for new feature directories. A feature exposes only its supported operations, types and components through an entry point. Routes load pages lazily. Authentication establishes the actor. Checkout coordinates authorized operations. Pricing, inventory and payment owners enforce their own rules. Each sale has one transaction owner. The API remains authoritative even when a client previews totals offline.

## A01 — Capture a reproducible baseline

**Deliverables** include a repository map, a dependency inventory and a redacted results summary under `docs/architecture/`. Keep raw traces and hashes in a new restricted run directory outside the checkout.

| Agent | Assignment |
| --- | --- |
| 1 | Map all 75 backend module directories, cross-module imports, transaction owners, runtime cycles and type-only edges. Trace one sale from device authorization through payment, stock and receipt. |
| 2 | Map the 37 POS features, route entry points, public interfaces, offline storage and browser tests. Record initial asset sizes and first-load chunks. |
| 3 | Map desktop, mobile, bridge, website, storefront, installer and deployment paths. Record independent locks, generated inputs, signing identities without keys, ports and tool versions. |

- [x] Record HEAD, status, locked dependencies, CI jobs and the tool versions actually used. Compare a clean checkout against the local changes without incorporating those changes.
- [x] Classify path consumers as source-only, generated, installed, persistent data or historical evidence. Identify who must update each one.
- [x] Run the validation guide on clean synthetic fixtures. Record skips, flaky cases, build warnings, p95 checkout latency, offline queue drain time and peak memory with the dataset and host profile.
- [x] Recount the review observations. There were 309 allowed web imports across 160 files, two feature-root `index.ts` files, six desktop deep imports and seven tracked npm lockfiles. Record any difference with its cause.

**Exit** — A clean build and the critical sale, replay and recovery scenarios are reproducible. Every outstanding failure has an owner. Resolve baseline failures affecting a later change before starting that change.

**Rollback** — Stop only the processes created for this run. Retain failed evidence. A01 changes no app behavior.

## A02 — Organize documentation and the repository root

| Agent | Assignment |
| --- | --- |
| 1 | Classify maintained feature guides, historical plans and release reports. Build an index with links to the originals. |
| 2 | Compare deployment and security guides against Compose and Caddy. Document the current edge, rollback edge and internal POS Nginx separately. |
| 3 | Find inbound references, generator inputs and Git attributes. Add a link and path checker for active documents and root entry points. |

- [x] Move `P3_ADVANCED_FEATURES_PLAN.md`, `P5_P6_PLAN.md` and `POS_GAP_CLOSURE_TRACKER.md` into `docs/roadmap/` in a single reviewed link update.
- [x] Move `RECEIPT_INVOICE_IMPLEMENTATION.md` to `docs/features/receipts/` and `SMART_PROCUREMENT_IMPLEMENTATION.md` to `docs/features/procurement/`. Fix relative paths inside each file and inbound references. Retain short forwarding pages where published links require them.
- [x] Correct [deployment](../DEPLOYMENT.md) and [security](../SECURITY.md) guidance. Root Compose uses Caddy. The old edge Nginx configuration is for rollback. Keep the web image's internal Nginx behavior.
- [x] Keep `docs/developer` and runnable `examples` stable. Index historic reports by release revision. Preserve evidence-linked paths and hashes. Review the tracked `.zcode` plan before any archive decision.
- [x] Keep root README, Git, npm, environment example, Compose and Docker discovery files. Ignore local logs and dependencies in the editor if desired. Preserve existing QA folders in place.

**Exit** — All active links resolve, guide generation passes, historical records remain unchanged and every top-level item has a documented purpose. Verify the diff contains no runtime edits.

**Rollback** — Reverse the affected document move and its link update together. Retain the corrected operating guidance.

## A03 — Enforce boundaries and add native CI

| Agent | Assignment |
| --- | --- |
| 1 | Extend the TypeScript import checker to backend domains, desktop main/preload and mobile app/src. Test aliases, relative paths, re-exports, type imports, dynamic imports and CommonJS. |
| 2 | Prepare isolated Windows desktop check, test and packaged UI build steps. Document Electron prerequisites and build output paths. |
| 3 | Prepare Android check, unit test and Expo export steps. Inventory emulator, SDK and JDK requirements for the separate package rehearsal. |

- [x] Keep the existing eight CI jobs. Add native jobs with independent caches and shared packages built first. Pin a compatible Node version for each job after a clean run. Ensure the scope includes the website tests and lint that its current build job omits.
- [x] Capture existing native and backend exceptions as exact reviewed edges in separate lists. Fail on new edges and stale exceptions. Distinguish runtime dependency cycles from type-only references. Never suppress a whole module.
- [x] Add deliberate failing test fixtures for a private package import, an application-to-application source import, a backend reverse dependency and a deep feature import. Confirm public consumers and lazy routes still pass.
- [x] Add an ownership table. Use GitHub CODEOWNERS only when real responsible teams or accounts are known.

- [x] Confirm all ten jobs pass in GitHub Actions on the integrated revision.

**Exit** — The checker detects all deliberate violations. Clean CI covers both clients. Existing exceptions cannot grow unnoticed. No signing keys, raw lab records or credentials enter CI.

**Rollback** — Revert the affected checker or job in isolation, retain the previous checks and keep the failing example for correction.

## A04 — Stabilize shared contracts and client imports

| Agent | Assignment |
| --- | --- |
| 1 | Add contract fixtures for accepted and rejected v1 payloads, rounding, mixed tenders, receipt identities, old clients and error shapes. |
| 2 | Verify the public exports of `@ezpos/pos-core` against both consumers. Add missing exports and declaration tests before changing imports. |
| 3 | Migrate Electron consumers after the exports pass. Check Expo resolves the same built package without a second React runtime. |

- [x] Declare the desktop core dependency explicitly and update its independent lockfile. Replace the six source imports in `ezPosDesktop/src/main/register.ts` with public exports, including the `offlineCash` namespace where needed.
- [x] Build from clean source with no pre-existing shared `dist`. Check TypeScript declarations, Electron bundling, Metro resolution and equivalent calculations across clients.
- [x] Remove the exact native exceptions as they disappear. Keep existing API wire formats, SQLite schema and web IndexedDB keys unchanged.

**Exit** — Zero native imports into shared package internals, successful independent installs and matching totals, operation keys and allowance decisions for the same fixtures.

**Rollback** — Restore consumer imports and matching locks first. Retain compatible public exports until every consumer has reverted.

## A05 — Reduce web POS feature coupling

| Agent | Assignment |
| --- | --- |
| 1 | Separate report formatting and reusable tables from report pages. Test dates, currency, totals, filtering and exports. |
| 2 | Define narrow product and barcode interfaces. Preserve query cache keys, permissions, lookup order and scanner focus behavior. |
| 3 | Cover checkout, finance and inventory callers, including backup and restore. Add browser tests for cart persistence and payment failure. |

Migrate one group of consumers at a time. Assign each caller file to exactly one agent, even if it uses several providers. The coordinator removes resolved entries from [the exception list](../../scripts/existing-feature-imports.txt).

- [x] **A05.1** — Start with 30 report utility and 17 report table edges. Retain business-specific formatting in reports. Move only generic rendering into shared web UI. Avoid importing the entire reports page tree into checkout.
- [x] **A05.2** — Finish remaining reports consumers, then products and barcodes. The original 73, 56 and 40 edges include the first 47. Do not count them twice.
- [x] **A05.3** — Replace direct reads of the POS offline database from backups with a tested public operation. Migrate the other POS, inventory health and finance callers. Preserve scope, permission and error handling.
- [x] **A05.4** — Resolve remaining edges in small batches. Extract cart editing, tender state and receipt presentation from large components only behind tested interfaces. Keep route URLs, IndexedDB stores, cart keys and service-worker update behavior.

**Exit** — On the reviewed baseline the first batch reduces 309 to at most 262. Target zero private cross-feature imports at phase end. Any remaining edge keeps the phase open until resolved or explicitly accepted with an owner and removal condition. No replacement through a broad re-export, new runtime cycle, broken lazy route or offline asset.

**Rollback** — Keep transitional exports until callers pass. Restore one caller group at a time and retest browser reload with a pending sale. Never clear browser storage to obtain a pass.

## A06 — Separate authentication, checkout and sales

| Agent | Assignment |
| --- | --- |
| 1 | Extract pack resolution, pricing and stock selection from `modules/auth` into their business owners behind explicit interfaces. Keep session verification and permissions intact. |
| 2 | Extract read-only invoice, receipt and dashboard queries from `sales.service.ts`. Keep writes unchanged until the coordinator integrates the read split. |
| 3 | Build compatibility fixtures for authorization, branch isolation, multi-unit stock, overrides, refunds and interrupted payments. Review transaction boundaries and reverse imports. |

- [x] **A06.1** — Freeze examples of old request bodies, HTTP status codes, response fields, receipts and resulting ledger entries. Run old and new code on separate equivalent fixtures. Never send duplicate writes to the same register.
- [x] **A06.2** — Move read queries and pure policies. Keep temporary forwarding functions. Route both web and device adapters through the same trusted checkout decisions.
- [x] **A06.3** — The coordinator alone edits sale creation and reversal orchestration. Pass the existing transaction to stock, payment and ledger operations. Preserve lock order, tax rounding, FIFO, batch and serial checks, idempotency and post-commit notifications.
- [x] **A06.4** — Remove the reverse dependency from sales into authentication policy files. Verify rejected and interrupted sales leave no partial effects. Run multi-counter races, retries and paired-server tests.

**Exit** — No authentication↔sales policy cycle. Unauthorized cross-business and cross-branch attempts fail. One accepted operation produces one invoice and exactly its intended tenders, stock movements and ledger effects. Retries produce no new effects. No database migration or protocol change.

**Rollback** — Restore the previous service wiring and matching adapters together. Preserve operation keys and outboxes. Reconcile uncertain receipts before retrying collection.

## A07 — Restructure Windows and Android by feature

| Agent | Assignment |
| --- | --- |
| 1 | Windows — separate device profile, session, journal access and checkout coordination from `src/main/register.ts`. Keep privileged operations in main and the preload API restricted. |
| 2 | Android — split `Register.tsx`, `Trade.tsx`, `Baskets.tsx` and `platform/client.ts` into feature UI, operations and platform adapters. Keep navigation and trusted origin behavior. |
| 3 | Exercise shared fixtures on both clients. Cover offline limits, interrupted payments, storage failure, receipt recovery and upgrade compatibility. |

- [x] Begin with read-only history and lookup. Then migrate baskets and tender entry. Move offline writes last. Run storage and retry tests after each step.
- [x] Preserve `com.ezpos.pilot`, Electron user data, Local State, protected device data, SQLite and WAL files. Keep `build/main.cjs`, preload, shell and embedded web UI entry points.
- [x] Preserve `com.ezpos.mobile.pilot`, signer lineage, `index.ts` → `app/App.tsx`, SecureStore keys `ezpos.reader.device.v1` and `ezpos.reader.session.v1`, and `ezpos-counts.db`.
- [x] Verify the existing clients against the refactored API first. Then run new clients on the same supported contract. Compare each platform's supported features with the [feature review](../multi-terminal/rc38-feature-review.md).

**Exit** — Packaged Windows and emulator builds reopen pending cash on isolated profiles. Upgrade, interrupted replay and compatible return paths preserve the register, shift and original keys. Closed shifts reconcile with no unexplained differences.

**Rollback** — Use a compatible prior reader on a disposable copy. For Android, repackage known-good code with a higher lab version code and the same lab signer where required. Stop if compatibility cannot be proven. No uninstall, forced downgrade or journal reset.

## A08 — Separate infrastructure source from installed paths

| Agent | Assignment |
| --- | --- |
| 1 | Move Caddy, then MinIO server and initialization inputs together, then rollback Nginx. Supply Compose context and Dockerfile updates to the coordinator. |
| 2 | Separate Windows source lookup from installed paths in staging, release checks and service scripts. Test server, counter and combined layouts. |
| 3 | Compare rendered service definitions, volume names, environment lookup, exposed ports, build inputs, backup paths and operating instructions before and after each move. |

- [x] Keep both Compose entry points at root. Preserve defaults, environment lookup and service identities. Keep the POS SPA configuration with its image.
- [x] Introduce explicit source path resolution in build tools. Verify it from outside the working directory. Move `ezPosLocalServer` source to `infrastructure/local-server` only after staging tests pass. Update CI discovery and docs at the same time.
- [x] Preserve required installed paths including `ezPosBackend`, `ezPosLocalServer`, `pos/dist` and `bridge`. Compare staged file inventories with [the release requirements at the starting revision](https://github.com/mdarif23/digtal-khata-pos/blob/974ff6a3ae26abcb5502267f14881c942a8cc03e/ezPosLocalServer/release.mjs). Do not use symlinks.
- [x] Validate migration coverage from the actual Drizzle journal. Keep optional pilot SQL outside production migrations. Rehearse restore into fresh lab destinations.

- [x] Run the A08 API and POS image builds and filesystem checks on a Linux Docker runner.

**Exit** — Source paths change while installed paths, service identities, volume references and access controls stay compatible. Both workspace images and Windows role previews pass. No live services or volumes moved.

**Rollback** — Reverse the affected build-context and source move together. Rebuild the previous stage in a fresh directory. Never remove volumes or overwrite installed folders.

## A09 — Move applications in seven batches

**Agent 1** owns each application move and local references. **Agent 2** updates dependent applications and prepares the matching CI, staging and workspace edits for coordinator review. **Agent 3** runs independent clean-install, stale-path and behavior checks. The coordinator integrates one row and validates it before the next move.

| Order | Source → target | Consumers and additional proof |
| --- | --- | --- |
| A09.1 | `ezPosStorefront` → `apps/storefront` | Compose, CI, merchant Playwright servers, renderer token and hosted shop purchase |
| A09.2 | `ezPosHardwareBridge` → `apps/hardware-bridge` | Distribution builder, API download destination, simulated adapters and installed bridge layout |
| A09.3 | `ezPosWebsite` → `apps/website` | Developer guide inputs, API documentation generators, website QA Playwright dependency, portal and admin journeys |
| A09.4 | `ezPosDesktop` → `apps/desktop` | Shared build prefix, embedded POS build destination, journal fixtures, artifact checker and installer |
| A09.5 | `ezPosMobile` → `apps/mobile` | Local core dependency, lockfile, Metro watch folders, Android entry, device-session and pilot fixtures |
| A09.6 | `ezPosBackend` → `apps/api` | Root workspace, TypeScript references, Docker inputs, SQL paths, web servers, downloads, docs and service staging |
| A09.7 | `pos` → `apps/web-pos` | Workspace, Vite, Playwright, desktop UI output, website QA, boundary paths, offline shell and installer |

- [x] Before each move, search tracked consumers and read applicable application instructions. Confirm the previous batch's tests are green. Use a tracked-file move in a clean checkout, leaving generated output and private data behind.
- [x] Preserve package names. Update affected root scripts, workspace preparation, lock paths, TypeScript configs, Dockerfiles, `.dockerignore` allowlist, `.gitignore`, CI caches, generators and public onboarding links. Recheck desktop output paths before allowing Vite to empty a build directory.
- [x] Keep independent package locks. Review dependency versions for accidental changes. Verify Linux casing and Windows path behavior. Reclassify historical and installed literals instead of performing global search-and-replace.
- [x] Run all affected checks, including web checkout after each move. Record the revision, remaining old-path matches and reasons. Update both this guide's active links and the validation commands as paths change.

[Local validation](a09.md) covers all seven moves. All ten [hosted jobs](https://github.com/mdarif23/digtal-khata-pos/actions/runs/51561725410) passed on `754360c8`.

**Exit** — All seven apps install from clean source. No active source lookup depends on the old root names. Intentional installed and historical literals are documented. No symlink aliases, missing build inputs or package identity changes.

**Rollback** — Reverse the most recent move with its callers, locks and CI changes. If several moves must be reversed, use reverse batch order and verify after each one.

## A10 — Final software qualification

| Agent | Assignment |
| --- | --- |
| 1 | Full API, paired-server, storage, S01–S12 and isolated restore checks. Reconcile ledgers and compare recovery timing. |
| 2 | Web POS, browser workflows, accessibility, performance, website, storefront and generated guide validation. |
| 3 | Windows installer, emulator APK, package contents, compatibility and cross-platform settlement using fresh profiles. |

- [ ] Select one candidate revision. Rebuild from clean source. Match each result to its revision, inputs and artifact hashes. Record actual GitHub run IDs where available. Local results alone cannot establish hosted CI success.
- [ ] Compare A01 and A10 results under equivalent conditions. Investigate every missing test, new skip, unexplained slowdown or new dependency finding. Repeat the affected runs on the corrected candidate.
- [x] Rehearse reversal on a separate synthetic environment. Check old clients, pending operations and first new acknowledged sale after recovery.
- [x] Publish a redacted internal summary in the repository when authorized. Keep raw manifests, logs and artifacts restricted. Record open exceptions, deferred physical tests and rollout hold explicitly.

**Final verification** — The two candidate checks are recorded in the annotated tag after CI finishes. Verify the tag and CI run against the same commit using the [qualification record](a10.md).

**Exit** — Every applicable check has evidence on the candidate revision. All critical scenarios pass. No unexplained balance, inventory, authorization or recovery regressions remain. The result is a software qualification decision only.

**Rollback** — Keep the last verified revision as the reference. Reopen the phase that introduced the regression, fix it in isolation and repeat affected qualification. Keep the RC.39 baseline intact.
