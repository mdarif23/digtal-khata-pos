# Online Store Phase 5 implementation and verification

13 December 2026 · Local development workspace · Phase 6 has not started

[Implementation plan](ONLINE-STORE-IMPLEMENTATION-PLAN.md) · [Phase 0 findings](ONLINE-STORE-PHASE-0-REPORT.md) · [Selected test output](ONLINE-STORE-PHASE-5-TESTS.txt)

## Decision

Phase 5 is implemented locally. Keep serial sales off until each store has suitable cash fulfillment, inventory with serial and batch records, and trained staff. Keep the hosted address active during domain setup. Public deployment and live customer trials remain outside this run.

## What changed against the audit

| Phase 0 concern | Implementation and observable result |
| --- | --- |
| The catalog visibility lookup could truncate at 5,000 rows | The merchant API pages by product ID, filters on the server and fetches detailed variants for the displayed page. Select all captures matching IDs. Ordinary pages and exports use SQL limits and offsets. Availability uses the shared offer evaluator in groups of 500. |
| A merchant could advertise an unorderable serial product | Serial sales default off. Hosted cash checkout reserves quantity. Staff assign actual serials when confirming for packing or handing over pickup. Prepaid, unsupported bundles and legacy serial checkout remain excluded. |
| A restore could mix old design with current store data | The renderer uses saved theme, design, menus, SEO, contact and page snapshots. Restore publishes a new version and retains the editable draft. The dashboard lists pending areas. |
| Design changes lacked safe review and conflict handling | The editor loads the existing renderer with a signed preview, offers three viewport sizes and rejects stale design saves. An older client without a revision can only make the initial draft save. |
| Primary domain readiness and discoverability | Setup shows the store-specific DNS destination, verification and certificate states. HTTPS reporting occurs before canonical redirects. Primary switching requires both verification and certificate readiness. |

## Merchant workflows

### Products

Search by name or SKU. Combine category, published status, completeness and availability. A complete listing needs a description, image and active positively priced variant. Image quality uses the largest available shorter edge, with a 600 px threshold. Unknown dimensions prompt a review. Expand a variant to see POS price, online price source, eligibility, physical units and holds at accessible branches.

Choose specific products or all matches, review the counts and apply. The client sends up to 100 distinct IDs per request. Results identify failed items and keep them available for retry. A successful batch stays committed if a later one fails. Export and import use store-scoped JSON with existing product IDs. This format carries publishing, featured status, ordering, search metadata, online description, collection, related IDs, sold-out behavior and schedule. It does not create POS products or transfer media files. Schedule inputs use browser local time and are saved as UTC.

POS promotions can be compared for one unit with the appropriate permission. Online checkout continues to use its existing price-list calculation. The comparison does not promise automatic cart, customer-group or coupon discounts. The existing POS gallery remains the product-media source.

### Serial fulfillment

Enable the option in Products only for a prepared store. A qualifying order with serial lines goes through manual confirmation even if ordinary COD auto-confirms. Staff need packing permission in addition to the relevant order action. Enter one serial per unit under the corresponding sale line. Pickup also uses the existing collection code and cash acknowledgment.

The existing POS serial consumer checks the location and batch and records actual costs, sale line links and eligible warranties. Confirmation is the existing delivery inventory consumption point, so scan there before moving the order forward. Pickup consumes at collection. Pending cancellation releases holds. The existing sale reversal workflow handles restocking. This keeps the inventory ledger and warranty history in the POS.

### Design and publication

Use Customize to edit announcements, navigation, hero, collections, grids, testimonials and footer. Section controls support visibility and keyboard-accessible moves. Undo and redo retain up to 40 edits in the current session. Autosave waits about 1.4 seconds. When a competing save wins, preserve local edits with the recovery download, then reload and reconcile. The revision check covers theme/design edits. It does not provide collaborative merging of simultaneous page or settings edits.

The preview sizes are 390, 768 and 1280 px. The editor uses the existing storefront section renderer. Branding includes colors, fonts, Bengali typography, logo, favicon, social image, alt text and hero focal positioning. Cropping adjusts display position while retaining the source image. Pages and policies use the existing page editor. English and Bangla navigation includes search, shop, cart and account. Merchant copy and the entire checkout are not automatically translated.

| Change | When shoppers see it | Restore behavior |
| --- | --- | --- |
| Design, theme, menu, page content and publication flags, contact and store SEO | After publishing | A new live version copies the selected snapshot. Draft edits remain available. |
| Product visibility, online attributes, product SEO and merchandising | On save, subject to schedule and eligibility | Remain current |
| Stock, holds, prices, sales and orders | Live operations | Remain current |
| Domain routing, checkout methods, serial opt-in and operational flags | On settings change, subject to verification and cache expiry | Remain current |

Migration 0218 backfills pages on each current published version. Historical page states cannot be reconstructed. Restoring a legacy version without pages retains the currently published page set, or an empty set if unavailable. It never substitutes unpublished page edits.

Preview sessions suppress indexing and tracking and block checkout and payment verification. Exiting preview returns to published content. Canonicals, social images, product metadata, structured data and a tenant-specific sitemap use the shopper-facing renderer. The sitemap includes up to 49,000 product URLs. Larger catalogs need sitemap partitioning.

## Verification

| Check | Result |
| --- | --- |
| Isolated PostgreSQL, nine related backend suites | 118 passed. Included storefront, commerce, fulfillment, ledger, exchanges, bundles, pricing and permissions. |
| Final storefront integration rerun | 33 passed, already included in the 118. The expanded 20,000-product test took about 30 seconds locally. |
| Merchant website and shopper storefront Vitest | 47 and 16 passed respectively |
| POS online order and permission tests | 21 passed |
| Chromium merchant checks | All-matching review, failed-only retry, reorder, autosave, undo, redo, preview widths and stale-save recovery passed against fixture responses on localhost port 3001. |
| Chromium shopper checks | Mobile navigation at 375 px, collection URL, product sitemap, separate draft content, noindex, blocked analytics, checkout and payment verification, then exit to live content. |
| TypeScript | Backend, merchant website, storefront and POS app all passed with no emit. The workspace whitespace check passed. |
| Database | The isolated database was migrated and stopped after testing. The only pending migration on local PostgreSQL port 5432 was 0218. It was applied through the existing runner, bringing the journal to 219 entries. The before and after checks matched for 57 sales, aggregate sales value, 34 products and zero storefronts. |

Automatic approval review blocked recursive cleanup of six generated test directories under ezPosStorefront/.next with a policy rejection. They remain in the ignored build cache.

The 202 automated tests count distinct cases across the selected suites. Browser scenarios are additional. The backend used mock payments and console email. Both browser scripts use synthetic data. The shopper script runs a separate Next.js server against a fixture backend. No customer orders or stores were created in the merchant database.

### Critical scenarios

- Exported 200 pages of 100 products and compared the ordered IDs to all matches. Applied 200 batches marking all 20,000 hidden, checked every result ID and the filtered set, then exercised a mixed success and failure. Added the missing variant, retried the failed ID and confirmed one published and 19,999 hidden. These were sparse synthetic products. The test is a correctness check for stable data, not a throughput guarantee or a snapshot across concurrent catalog changes.
- Exercised visibility schedules, collections, sold-out handling, product SEO, price comparison and checkout using actual backend routes.
- Checked disabled and prepaid serial orders, missing, invalid and already sold serials, idempotent confirmation, pending cancellation, pickup with code, warranty linkage and restocking after refund. Scanner hardware and a multi-branch staff rehearsal remain untested.
- Sent two simultaneous design updates and observed one success and one conflict. A stale publish was refused. Verified draft page isolation, publication, restoration, unchanged inventory balances after placing an order, and the older snapshot fallback.
- Exercised domain verification failure, pending certificate rejection, promotion after issuance and redirect resolution using local fixtures. Public DNS propagation and certificate issuance were not exercised.

### Findings during testing

The first shopper browser run failed during hydration. Next.js reported an unstable time read during prerendering of request-specific tenant content. Storefront routes now render dynamically and the proxy excludes Next.js internal resources. The application still uses its existing tenant resolution and server-side renderers. Measure latency after deployment because the change affects rendering and caching. The browser check now waits for hydration before changing language.

## Deployment scope and residual risk

1. Apply [migration 0218](../apps/api/drizzle/0218_storefront_merchandising.sql) before deploying dependent backend and UI versions. Keep backups of existing versions. Confirm the backfilled page set on a populated staging tenant. The local merchant database had no live storefront.
2. Review a staging publish and restore, including both policies and menus. Check embedded preview with real merchant and store domains and browser third-party cookie restrictions. The local preview tests used a first-party session.
3. Verify DNS and HTTPS on an actual custom domain, then switch primary and confirm the hosted address redirects. No real DNS changes, certificate requests, payments or outbound email were performed here.
4. Rehearse a serial sale and return with real branch data and staff permissions before enabling that capability. Monitor bulk operations on heavily populated catalogs. Availability filtering scans all matching offers and export pagination assumes a stable result set.

## Code and repeatable checks

- [Catalog API](../apps/api/src/modules/storefronts/merchandising.ts), [sellability](../apps/api/src/modules/storefronts/sellability.ts), [order processing](../apps/api/src/modules/commerce/orders.service.ts) and [version service](../apps/api/src/modules/storefronts/storefronts.service.ts)
- [Product management](../apps/website/src/components/account/products-publisher.tsx), [visual editor](../apps/website/src/components/account/customize-editor.tsx), [POS fulfillment](../apps/web-pos/src/features/online-orders/pages/OnlineOrderDetailsPage.tsx) and [renderer proxy](../apps/storefront/src/proxy.ts)
- [Backend integration scenarios](../apps/api/src/test/storefrontPlatform.integration.test.ts), [merchant browser script](../apps/web-pos/store-editor-smoke.mjs) and [shopper browser script](../apps/web-pos/store-shopper-smoke.mjs). Run the browser scripts with Node from the pos directory. The merchant script expects the local website on port 3001. Backend integration tests require a disposable test database.
