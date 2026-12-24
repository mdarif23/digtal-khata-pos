# Deployment Runbook

This guide describes the [single-host Compose stack](../docker-compose.yml).
Production deployment remains on hold. For software checks use the
[isolated staging instructions](#isolated-docker-staging).
Resolve the [expense attachment storage risk](SECURITY.md#expense-attachments)
before enabling uploads or routing merchant traffic.

## Routing and certificates

[Caddy](../infrastructure/caddy/Caddyfile) publishes TCP ports 80 and 443 and UDP port 443.
It redirects HTTP to HTTPS and manages certificate issuance and renewal.

| Host | Internal destination |
| --- | --- |
| `ezpos.com`, `www.ezpos.com` | `website:3001` including the portal and `/saas-admin` |
| `api.ezpos.com` | `backend:3000` |
| `app.ezpos.com` | `pos:80` |
| `cdn.ezpos.com` | `minio:9000` |
| `ezpos.store`, tenant subdomains and verified custom domains | `storefront:3002` |

The [internal POS Nginx](../pos/nginx-spa.conf) serves static assets and
falls back to the SPA for client routes. The [legacy edge Nginx
configuration](../infrastructure/nginx/ezpos.conf) is a rollback reference. Switching back
requires the matching prior manifest and certificate configuration.
The current stack has no separate admin host, edge Nginx or certbot service.

## First deploy

1. Configure DNS for the hosts above. Follow the [storefront
   runbook](STOREFRONT-DEPLOYMENT.md) for wildcard DNS challenges, the
   renderer token, custom domains and media storage.
2. Provision a private `.env` from the [environment template](../.env.production.example).
   Use independent secrets. The database password is interpolated into
   a URL, so use URL-safe random text such as `openssl rand -hex 32`.
   Keep the integration encryption key available for recovery.
   The production backend refuses `PAYMENT_PROVIDER=mock`.
3. From the repository root, validate the approved configuration and build
   the release. Verify MinIO initialization exits successfully and review
   the public and private bucket policies before exposing traffic.
   ```bash
   docker compose config --quiet
   docker compose build
   docker compose up -d postgres minio
   docker compose run --rm minio-init
   docker compose run --rm backend npm run db:migrate
   ```
4. On a fresh database, seed the trial before any approved example plans.
   These examples use the default database and role.
   ```bash
   docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U ezpos -d ezpos < ezPosBackend/scripts/seed-trial-plan.sql
   # Optional for installations using the example catalogue
   docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U ezpos -d ezpos < ezPosBackend/scripts/seed-example-plans.sql
   docker compose up -d backend storefront website pos caddy
   ```
5. Verify TLS for each approved host, the API's `/healthz`, a website
   signup, verification email, trial creation and delegated access to the POS.
   Bootstrap the first platform admin only for an approved, verified account.
   The backend supports a temporary `PLATFORM_ADMIN_EMAIL` environment override
   for an existing account. Compose does not forward it by default. Remove
   the override and recreate the backend once the role is confirmed.

## Upgrades

Select the reviewed release and verify a restorable backup **before**
running these commands. Review all pending entries in the
[migration journal](../ezPosBackend/drizzle/meta/_journal.json) for
compatibility with both old and new services.

```bash
docker compose config --quiet
docker compose build
docker compose run --rm backend npm run db:migrate   # apply new migrations
docker compose up -d                                 # services may restart
```
Never edit the production schema by hand — every change goes through a
Drizzle migration (`npx drizzle-kit generate`, review the SQL, commit).

Confirm `/healthz` and the
Inventory Health staging checks before approving production rollout.
See the [Inventory Health release checklist](inventory-health.md#release-verification).

If the service rollout fails after compatible additive migrations, restore the prior
images and configuration and keep the database schema in place. Restore a backup only
when incident recovery requires reverting the data, since that also discards
writes made after the backup.

## Storage choices

For local POS development, run the API against a disposable PostgreSQL database and start the POS directly. Checkout does not require MinIO. [Product images](../ezPosBackend/src/modules/productImages/storage.ts) default to local disk. The [manual backup fallback](../ezPosBackend/src/modules/backups/backupStorage.ts) uses the server's temporary directory. Keep an independently protected copy of any backup that must survive cleanup. [Scheduled backups](../ezPosBackend/src/modules/backups/backups.service.ts) stay disabled without object storage credentials.

Storefront uploads and private evidence need configured storage. The API supports S3-compatible endpoints such as Cloudflare R2 and Amazon S3. Test browser uploads, public media URLs, authenticated backup access and blocked anonymous backup reads before changing providers. Keep the backup bucket private and separate. Review the [expense attachment risk](SECURITY.md#expense-attachments) first.

The full bundled Compose stack still declares MinIO, its initializer and its CDN route. Changing the API endpoint alone does not remove these services. Even a partial Compose run can require a synthetic `MINIO_ROOT_PASSWORD` while rendering configuration. The local POS workflow needs no MinIO installation or account.

## Isolated Docker staging

Compose builds the MinIO community server and client from pinned upstream
source releases. Both upstream repositories are archived. The storage image
choice should be reviewed before a production rollout.

Use a disposable host with synthetic data, a fresh environment file and
an unused Compose project name. Allow only approved build dependencies
and block external service traffic for the smoke test. The
[staging override](../docker-compose.staging.yml) adds loopback ports
but retains Caddy's public ports and production hostnames. Start only
the services listed below. Never run an unqualified `up` in the lab.
Use dummy values for the required DNS, ACME and renderer settings.
Set `JOBS_ENABLED=false` and
`API_ORIGIN=http://localhost:3000`, `SITE_ORIGIN=http://localhost:3001`,
and `POS_ORIGIN=http://localhost:5173` in a staging-only environment file.
Match `APP_URL` to `SITE_ORIGIN` and `BACKEND_URL` to `API_ORIGIN`.
Set `CORS_ORIGINS` to the comma-separated website and POS origins.
Clear inherited production settings before calling Compose. Shell variables
can override the staging environment file.
If you override the loopback ports, update these URLs before building the
images. Use independently generated staging secrets, `EMAIL_PROVIDER=none`,
and `SSLCOMMERZ_SANDBOX=true`. Production-mode boot still requires
`PAYMENT_PROVIDER=sslcommerz`. Omit provider credentials and skip payments.

```bash
compose=(docker compose --project-name "ezpos-staging-${RUN_ID:?set a unique lowercase run id}" --env-file .env.staging
         -f docker-compose.yml -f docker-compose.staging.yml)
"${compose[@]}" config --quiet
"${compose[@]}" build backend website pos
"${compose[@]}" up -d postgres
"${compose[@]}" run --rm backend npm run db:migrate
"${compose[@]}" exec -T postgres psql -X -v ON_ERROR_STOP=1 -U ezpos -d ezpos < ezPosBackend/scripts/seed-trial-plan.sql
"${compose[@]}" up -d backend website pos
```

Use a dummy signup account and check that the app creates a session and opens
the dashboard. Create a business and confirm its trial and delegated POS access.
Check the Inventory Health readiness steps using that same staging database.
These checks cover the application services. Test Caddy and object storage
separately with lab-only hostnames and local bindings.
When verification is complete, stop the staging project with
`"${compose[@]}" down`. The commands above use a separate project name and
do not require access to production secrets or data.

## Backups

Schedule a nightly logical backup in a protected directory. Use a script
with restricted file permissions and check the exit status before retention.

```bash
set -eu
umask 077
run=$(mktemp -d "/backups/ezpos-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")
docker compose exec -T postgres pg_dump -U ezpos -Fc ezpos > "$run/database.partial"
docker compose exec -T postgres pg_restore --list < "$run/database.partial" > "$run/contents.txt"
mv "$run/database.partial" "$run/database.dump"
(cd "$run" && sha256sum database.dump > database.dump.sha256)
```

Only consider a run for retention after the script succeeds. Save the
digest separately. A readable table of contents is a preliminary check.
Verify a complete restore before relying on a backup for recovery.

For a quarterly restore drill, provision an empty database on a disposable
PostgreSQL instance. Verify the target and backup digest before restoring.
Use a synthetic dump in the isolated lab.

```bash
pg_restore --exit-on-error --no-owner --dbname="${SCRATCH_DATABASE_URL:?set isolated destination}" backup.dump
```

Keep 30 days of protected dumps off-host. Capture consistent copies of
`pgdata` (via the database backup), `product-media`, `minio-data`,
`caddy-data` and `caddy-config`. Preserve configuration and key material
separately with restricted access. PostgreSQL dumps omit media, object
storage and TLS state. Verify database counts, sample image retrieval,
private bucket access controls and application startup after recovery.
See the [backup and restore guide](backup-restore/README.md) for
application-level recovery and limitations.

## Operational notes

See the [pricing operations and release guide](percentage-pricing/operator-and-release-guide.md) for checkout, schedule activation, price restoration, and reconciliation checks.

- **Jobs** run in the backend on the `JOBS_INTERVAL_MINUTES` interval, which
  defaults to 60 minutes. `JOBS_ENABLED=false` disables periodic sweeps.
  Inventory Health captures one snapshot per business-local day and does not
  backfill days when the scheduler was offline. Subscription sweeps can be run
  manually via `POST /api/saas/jobs/run`.
- **Rate limiting** is in-memory per process — correct for the single
  backend instance this compose file runs. Add a shared store before running
  multiple backend replicas.
- **SSLCommerz** uses separate callback paths for subscriptions
  (`/api/payments/ipn`) and sale intents (`/api/sales/payment-intents/ipn`).
  External sandbox verification and live credential activation require
  separate approval. Leave both disabled in the isolated lab.
- **Logs** from `docker compose logs -f backend` may contain sensitive data.
  Redact tokens, identifiers and personal details before sharing.
