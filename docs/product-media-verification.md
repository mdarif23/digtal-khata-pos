# Product media verification · 12 December 2026

The initial implementation was tested in isolation. The follow-up local activation is recorded below. No deployment or cloud provisioning was performed. A separate PostgreSQL 18 cluster on loopback ran the journal migrations and synthetic fixtures. No production accounts, buckets or customer data were used.

## Local activation and follow-up checks

A PostgreSQL custom backup of ezPosMain was restored to a temporary verification database. The backup and restore matched on 312 public tables, 33 products, 37 variants and 207 migration entries. The SHA-256 of ezPosMain-before-media-20261212.dump is 46196128631D0D6C5C35CE9F270C4E954158919DF0F676D8E43255C019FB188F.

Only 0213 and 0214 were applied to ezPosMain using the journal timestamps, migration hashes, advisory lock and a single transaction after rehearsal on the restore. The resulting 314 public tables and 209 migration entries were verified. Counts of products and variants were unchanged. There were no legacy product or variant image rows to import. Private local storage was explicitly enabled in the ignored backend environment. A probe successfully wrote, read and removed a file.

**Local stock dependency.** The main database was missing purchase and inventory migrations 0207–0212 before activation. The current ORM's opening stock insert fails SQL planning with PostgreSQL 42703 on the missing scan_code column. Applying those six migrations on the verification copy made the same EXPLAIN succeed. They remain pending on ezPosMain. The checkout and receiving tests below ran against the fully migrated test schema.

- All 33 local product edit reads succeeded. Across 30 local catalog reads the measured median was 5.88 ms and p95 was 10.46 ms. Edit reads took 8.02 ms median and 22.16 ms p95.
- Three Chromium journeys passed together in 1.5 minutes. The variant journey now uploads one photo to an option and shares it with a specific additional variant during product creation. After editing and saving, three of four variants resolved to one thumbnail URL. The gallery journey took 15.8 seconds.
- A focused backend rerun passed 12 tests, with one cloud test skipped. The test cluster covered cross-tenant access, publication, MIME and path validation, private address rejection, quota concurrency, downgrades and stale gallery edits.
- The actual legacy CLI ran on synthetic data. A valid HTTPS product link and variant link produced one shared asset with both primary flags set. A deliberately unreachable test URL was reported as a failed import and preserved. A second run only retried that failed link.
- Ten synthetic 1200 × 900 JPEG files were processed sequentially on local storage. Ingest median was 825 ms and p95 was 1,123 ms. Inputs totaled 8,957,359 bytes, with 33,846 bytes of thumbnails. These figures exclude the other three derivative sizes from the thumbnail count. Fifty local thumbnail reads measured 0.42 ms median and 0.92 ms p95. Fifty catalog reads for the synthetic variant fixture measured 15.03 ms median and 28.24 ms p95. These are service and filesystem timings without network latency.

## Initial results

| Check | Local result |
| --- | --- |
| Backend npm run build | Passed |
| POS TypeScript project build and Vite production build | Passed |
| Hosted storefront and website Next.js builds | Passed |
| Backend test selection | 80 passed, 0 failed, 1 isolated cloud test skipped in 117.1 s |
| Final combined Chromium browser run | 3 passed in 1.9 minutes. The media journey took 15.6 s. |
| Storage transfer and reverse cutover | 19 of 19 verified in both directions |
| Recovery test | 38 of 38 restored assets verified |

These are local test durations, not production latency guarantees. The backend selection covered product images, backup and restore, product imports and exports, products, SaaS admin, storefront v1, hosted storefronts and webhooks. Use a disposable local database named ezpos_test, INTEGRATION_TESTS=1 and a temporary MEDIA_ROOT. Seed the test trial plan using the existing Playwright global setup. Run the selected tests serially with tsx --test --test-force-exit --test-concurrency=1. For the browser journey build the backend and storefront, then run Playwright in pos with E2E_DATABASE_URL, E2E_POS_ONLY=1, E2E_API_BUILT=1, E2E_MEDIA_SHOP=http://localhost:3002, matching BACKEND_URL and E2E_API_ORIGIN, a unique STOREFRONT_DEV_SUBDOMAIN and a temporary shared STOREFRONT_RENDERER_TOKEN. Select media.spec.ts and the purchase and variant-generation journeys in core-pos-lifecycle.spec.ts. Enable MEDIA_CONTRACT_TEST=1 only for a dedicated, empty test storage profile. Never point integration tests at a live database or bucket.

## Browser evidence

| Capture | What it shows |
| --- | --- |
| [Before](media-before.png) | Edit Product without the gallery |
| [After](media-after.png) | Six managed photos, ordering, primary and metadata |
| [Mobile library](media-library-mobile.png) | Library layout on a 390 px viewport |
| [Storefront](media-storefront.png) | Real hosted renderer with a locally published test catalog and six processed photos |

The browser fixtures draw synthetic shirt images and upload the PNG files to the real API. The checks include malformed image rejection, cancel after failure, selecting a primary, reordering, updating alt text, save and reload, private access, cross-business denial, legacy upload registration, deduplication, sharing and deletion protection, crop and rotation as a separate copy, moving an unused file to trash, restoring it, and opening the library at widths of 1440, 1024, 768 and 390 pixels. The local Next.js renderer loaded the selected photo, advanced the gallery, entered fullscreen, zoomed and navigated with the keyboard. A separate regression journey exercised a product without images, purchase, split receiving, checkout and refund. The variant generator regression exercised creation and editing of four option combinations.

## Data and storage evidence

- A PostgreSQL integration fixture verified shared option images across three colors and four sizes, 12 variants, legacy URL preservation, stable pagination, POS thumbnail resolution, public delivery, visibility revocation, stale revision rejection and a committed media event. A simultaneous upload test allowed only one of two images under a 1 MiB quota. Lowering the quota left existing bytes unchanged.
- Sharp tests covered invalid data, incorrect MIME, SVG rejection, EXIF orientation and removal, transparency, and small source dimensions. A manual in-memory HTTPS download decoded a 544 × 184 PNG. A 301 response was rejected. Private IPv4, loopback, link-local, IPv6 literal, non-HTTPS and alternate ports were rejected.
- On a snapshot of 19 ready assets totaling 757,104 bytes, the CLI copied and verified all 19 to a second local profile. The reverse migration and source verification each reported 19 completed and zero failed. No source files were removed.
- A later PostgreSQL custom-format dump was restored into a separate database with a separate copy of the files. The restore contained 40 links and 38 assets. All 38 manifests verified with zero failures. Legacy inventory on the restore reported the test product link without modifying it.
- A local build initially ran out of Node heap. The successful backend build used NODE_OPTIONS=--max-old-space-size=4608. The initial storefront installation had Next.js 16.4.3 despite the lockfile specifying 16.5.1. The build flagged a security advisory. Installing the pinned dependencies restored 16.5.1 and the build passed. The POS Vite build reported large bundles.

## Limits of the evidence

Cloud adapter contract testing needs a dedicated test bucket and credentials. No real R2, AWS, other S3 endpoint or CDN was exercised. The local contract includes write, read, stream, metadata, copy, existence, list, remove and path validation. Cloud performance, disaster recovery, cache purges and live cross-provider transfer remain unverified. Production-scale throughput, accessibility with assistive technology, every operational screen, live webhook consumers and failure injection during machine or network outages remain unverified. No external legacy catalog was bulk imported.

Processing is bounded and synchronous per upload. Recovery uses client retries and scheduled cleanup of expired reservations. There is no durable queue to resume the user's upload after browser refresh. Ready unassigned files require review, and the cleanup worker only purges expired or explicitly removed items. Original upload binaries are discarded after optimization. The dashboard shows current states and 30-day additions, without a historical billing or cost model. Storage on the old independent storefront design uploader still relies on its existing registration metadata. Back up its objects separately too. Product and variant galleries are independent and the store displays one resolved gallery at a time.
