# Product media in ezPos

## Audit and design

The POS application lives in `apps/web-pos`. The React Hook Form and Zod Add Product page previously picked one file and performed a separate S3 PUT after creating a product. The edit page hid the picker and the server returned empty file fields. Variant files and manual URL fields did not participate in transactional saves. Spreadsheet imports can also populate product_images. The audited local PostgreSQL database had zero rows in both image tables. This says nothing about customer databases.

The existing Drizzle product_images and variant_images tables had tenant-aware parent keys, ordering and a primary flag. They lacked reusable asset IDs and publication controls. products.service used the product primary for catalog thumbnails. The v1 scoped storefront API and the Next.js hosted renderer share storefront.catalog.service. Their image join multiplied product and variant rows before pagination. The hosted catalog uses explicit product visibility. External catalogs use active products for an online business. The website is the subscription and storefront management portal. Storefront design files and expense attachments use existing object-storage helpers and have separate lifecycles. Product media is business-wide. Existing authentication, membership, location validation, subscription write gates and product permissions apply.

The system keeps those tables and catalog paths. The media_assets ledger records tenant, immutable asset ID, storage profile and provider, upload SHA-256, original size, format, normalized dimensions, actor, state and per-derivative byte counts and hashes. media_links joins product, option and variant associations. The backend uses Drizzle SQL transactions for the ledger and association writes. Product image URLs are compatibility values. Managed delivery uses the asset ID and environment base. Changing provider never changes a gallery ID.

## Local setup and changes

1. Use the Node version for each project. Run `npm ci` at the repository root for the API and web POS. The website and storefront have separate locks. From the root, run `npm ci --prefix apps/website` and `npm ci --prefix apps/storefront`. Sharp needs the native optional dependencies for the runtime OS.
2. Back up PostgreSQL and existing media. Verify DATABASE_URL. From the root, run `npm run db:migrate -w apps/api` for 0213_product_media and 0214_media_upload_sessions. The first adds the ledger, association metadata, option key, indexes, view and revision. The second adds the short-lived legacy upload handshake. No existing files or legacy rows are removed. Scripts are journaled. Avoid schema push because the custom view and partial indexes are SQL migrations.
3. For local work set STORAGE_PROVIDER=local and MEDIA_LOCATION=default. MEDIA_ROOT defaults to the service account's .ezpos/media directory. Use a private persistent volume outside the application checkout and static roots. Mount the same volume on every API instance and worker. Only the service account should be able to write here, including symlinks. Set BACKEND_URL to the API origin without /api and CORS_ORIGINS to the allowed app origins. Run npm run dev in each app. Configure the hosted renderer's existing token and tenant settings when using it.
4. The Products screen uses the POS API origin for authenticated blobs. On Add or Edit, choose photos, paste or drag files, or enter direct HTTPS links you have permission to copy. Choose the product, an option or a variant from the gallery selector. Share one gallery with multiple variants. Removing a link leaves the asset in the library. Save commits gallery edits together with the product. Successful uploads remain in the library after cancellation or refresh. A refresh cannot restore unsubmitted form edits or browser File objects.

## Object storage and delivery

Use one dedicated private bucket with public ACLs and website hosting disabled. Create a restricted service identity for object read, write, delete and head, plus list for diagnostics. Use workload credentials for AWS or server-side secrets for compatible services. Never put these in Vite, Next public variables or source. Product upload and delivery are proxied by Express. Bucket CORS is unnecessary for this path. Preserve any independent settings needed by older expense or website-design uploads. Keep those public legacy buckets separate from private product storage.

| Backend setting | Meaning |
| --- | --- |
| STORAGE_PROVIDER | local, r2, s3 or s3-compatible |
| MEDIA_LOCATION | Stable profile name, unique per storage location |
| MEDIA_OTHER_LOCATIONS | JSON map of historical or migration profiles with provider and root, or bucket, endpoint, region, accessKeyId and secretAccessKey |
| S3_BUCKET, S3_ENDPOINT, S3_REGION | For R2 use the account S3 HTTPS endpoint and auto region. For AWS use its region and omit the endpoint. For compatible stores supply the endpoint and region. |
| S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY | Server-side credentials only |
| MEDIA_BASE_URL | Origin serving /api/media/public including HTTPS custom domain, defaults to BACKEND_URL |
| MEDIA_MAX_UPLOAD_MB, MEDIA_QUALITY | Server file ceiling, default 10 MiB, and WebP quality from 30 to 100, default 82 |
| JOBS_ENABLED, JOBS_INTERVAL_MINUTES | Existing scheduler controls session expiry and cleanup |
| NODE_OPTIONS | On memory-constrained build hosts use --max-old-space-size=4608 for TypeScript |

Configure DNS and TLS for the delivery origin and proxy only the public route to the API. Never map the private bucket to a CDN. Include the entire path in the cache key. Honor private/no-store on authenticated responses and the 60-second cache lifetime on published files. Purge all four public size URLs on urgent revocation. Replacements use new IDs. Hosted product data revalidates after 10 seconds. Already downloaded files cannot be recalled. A file visible through another live association remains public. Legacy external URLs retain their original host's access rules.

## Usage, processing and recovery

The mediaLibrary and mediaEditing plan flags default to enabled unless explicitly disabled. The editor makes a copy using the browser canvas. General uploads still accept photos edited outside the app. The effective plan combines maxMediaStorageMb with maxProductImages, maxVariantImages, maxMediaFileMb and maxMediaBatch. The defaults without overrides are no storage cap, 30 images per gallery, server upload ceiling and 12 files per picker selection. maxMediaBatch is a UI selection limit. Each file is one independently authorized request. The API limits upload requests per business and four concurrent ingest operations per process. No new plan prices or plan assignments are seeded.

Sharp rejects unsupported formats, mismatched declarations, multi-page files, over 32 million pixels or over 16000 pixels per dimension. It auto-orients and re-encodes JPEG, PNG, WebP and AVIF, discarding EXIF, into WebP bounded by 150, 400, 800 and 1600 pixels without enlargement. Only those four files are retained. The largest sanitized derivative is the editor source. HEIC, SVG and animated images are unsupported. The editor creates a separate version. Inputs from URLs must use public HTTPS on the default port. Only validated public IPv4 DNS answers are used, the chosen address is pinned and redirects are rejected. The time limit is 12 seconds.

Actual derivative bytes are reserved under a business advisory lock before any storage write. Ready and processing assets plus existing storefront_media count toward the plan. Shared links do not increase usage. Trash and failed objects do not consume customer allowance, but still incur provider charges until purged. Downgrades preserve existing files. Monitor failed uploads, quota responses, stale reservations, free disk, provider errors and the SaaS overview. The scheduler reclaims abandoned processing rows after two hours and retries failed purges after one hour. Deleting unused files schedules purge after seven days. Ready unassigned files remain available until deliberately removed. They may belong to a draft. Use the Unused filter to review them. The Trash filter supports restoring assets within the retention window, subject to quota and duplicate checks.

## Storefront v1 and synchronization

Use the existing storefront key with products:read. Keep secret keys server-side. Domain restrictions, key rate limits and business-mode checks continue to apply. GET /api/v1/storefront/products returns lightweight product images. GET /api/v1/storefront/products/{productId} returns data.images as primary-first URL strings, primaryImage, gallery, mediaRevision and variants with imageIds and resolved gallery. Each gallery entry includes id, url, thumbnailUrl, small, large, alt, caption, width, height, sortOrder and isPrimary. Legacy dimensions may be null. Resolution prefers an explicit active variant gallery, then the matching option with the lowest numeric option ID, then the product. Hidden photos are filtered before fallback. Use a placeholder on empty or failed loads.

```js
const response = await fetch(apiOrigin + '/api/v1/storefront/products/' + productId, {
  headers: { Authorization: 'Bearer ' + publishableKey }
})
if (!response.ok) throw Error('Catalog unavailable')
const { data } = await response.json()
const variant = data.variants.find(v => v.id === selectedId)
const photos = variant?.gallery?.length ? variant.gallery : data.gallery
const card = photos?.[0]?.small ?? data.images[0] ?? null
```

The product.media.updated event is added to the existing signed delivery outbox in the association transaction. Subscribe by name or wildcard. Verify the HMAC on the original body using the endpoint secret and reject stale timestamps. Deduplicate using data.eventId. Cache per business and product, compare data.mediaRevision and refetch on change. The existing sweep retries deliveries and records history. External caches must implement this refresh. Poll as a fallback and recheck publication when product or channel status changes.

## Migration and rollback

Run commands from apps/api with controlled operator access. Keep the database and both profile credentials private. Do not change the destination of an existing location name.

- Inventory legacy rows with npx tsx scripts/media-legacy.ts BUSINESS_ID. Review rights, quotas and network costs. For approved HTTPS imports supply MEDIA_OPERATOR_ID and add --import-https. Each product commits independently with revision checking. Failures and duplicates retain their legacy link. Rerun for outstanding links. Local paths and non-HTTPS hosts require manual review. Export the old associations before importing for rollback.
- Set MEDIA_OTHER_LOCATIONS to include the target profile, for example {"archive":{"provider":"local","root":"D:/ezpos-media-archive"}}. Use npx tsx scripts/media-storage.ts default archive for counts, transfer bytes and IDs. Append --verify to check source sizes and hashes or --apply to copy and verify before switching each row. Capture JSON lines to a protected log. Conflicting destination data is never overwritten. Failures are retried three times. Rerun to resume. Source files are retained.
- Switch new writes to the destination profile and retain the old configuration under its previous name. Repeat the transfer to catch concurrent uploads. Reverse the profile arguments with --apply for rollback. Keep previous objects through a verified restore and retention review. Never automate source deletion.
- Back up PostgreSQL with point-in-time recovery and independently snapshot or version every media location. The business backup alone does not contain all product binaries. Restore both into an isolated environment, verify the manifest, counts and public/private access, and serve only after reconciliation. Restore missing objects from a verified copy at the original immutable key. Quarantine unexpected objects for investigation. Never infer ownership from the path. For application rollback keep the additive schema, disable writes, revert application code and restore old association snapshots if needed. Earlier catalog readers do not enforce the new visibility flags, so block external reads until verified.
