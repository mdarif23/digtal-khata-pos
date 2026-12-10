# Deployment Runbook

Target: a single Linux host running Docker Compose with the domain split
`ezpos.com` (website + portal), `app.ezpos.com` (POS), `api.ezpos.com`
(backend API). `admin.ezpos.com` resolves to the same website container —
`/saas-admin` is guarded by platform-admin auth.

## First deploy

1. **DNS**: A records for `ezpos.com`, `www`, `app`, `api`, `admin` → the host.
2. **Configure**: `cp .env.production.example .env`, then fill every value
   (`openssl rand -base64 32` for DB password, `-base64 48` for the JWT
   secret, `-base64 32` for INTEGRATION_ENCRYPTION_KEY — WooCommerce
   credentials are encrypted with it). Production refuses
   `PAYMENT_PROVIDER=mock`.
3. **Build & start**:
   ```bash
   docker compose build
   docker compose up -d postgres
   docker compose run --rm backend npm run db:migrate
   docker compose up -d
   ```
   Seeds (run once, order matters):
   ```bash
   docker compose exec postgres psql -U ezpos -d ezpos -f - < ezPosBackend/scripts/seed-trial-plan.sql
   docker compose exec postgres psql -U ezpos -d ezpos -f - < ezPosBackend/scripts/seed-example-plans.sql
   ```
4. **TLS**: run certbot against the webroot (`nginx/ezpos.conf` already
   routes `/.well-known/acme-challenge/`), then uncomment the 443 blocks and
   `docker compose restart nginx`. Renewal: a monthly cron running
   `certbot renew --webroot -w <webroot> && docker compose exec nginx nginx -s reload`.
5. **First admin**: register normally on the website, then
   `docker compose exec postgres psql -U ezpos -d ezpos -c \
     "UPDATE users SET platform_role='platform_admin' WHERE email='you@example.com'"`
6. **Smoke test**: sign up on the website → business + trial created →
   verification email arrives → POS opens at `app.ezpos.com`.

## Upgrades

```bash
git pull
docker compose build
docker compose run --rm backend npm run db:migrate   # apply new migrations
docker compose up -d                                 # rolling recreate
```
Never edit the production schema by hand — every change goes through a
Drizzle migration (`npx drizzle-kit generate`, review the SQL, commit).

For the Inventory Health release, take a verified backup and apply migrations
`0131`–`0135` before replacing the running backend. The programmatic migrator
uses the runtime dependencies shipped in the image. Confirm `/healthz` and the
Inventory Health staging checks before approving production rollout.
See the [Inventory Health release checklist](inventory-health.md#release-verification).

If the service rollout fails after these additive migrations, restore the prior
application image and keep the database schema in place. Restore a backup only
when incident recovery requires reverting the data, since that also discards
writes made after the backup.

## Isolated Docker staging

Compose builds the MinIO community server and client from pinned upstream
source releases. Both upstream repositories are archived. The storage image
choice should be reviewed before a production rollout.

Use a separate runner or host and a unique Compose project name. Set
`API_ORIGIN=http://localhost:3000`, `SITE_ORIGIN=http://localhost:3001`,
and `POS_ORIGIN=http://localhost:5173` in a staging-only environment file.
Set `APP_URL`, `BACKEND_URL`, and `CORS_ORIGINS` to the same staging origins.
If you override the loopback ports, update these URLs before building the
images. Use independently generated staging secrets, `EMAIL_PROVIDER=none`,
and `SSLCOMMERZ_SANDBOX=true`. Production-mode boot still requires
`PAYMENT_PROVIDER=sslcommerz`. The signup smoke test does not make a payment.

```bash
compose=(docker compose --project-name ezpos-staging-smoke --env-file .env.staging
         -f docker-compose.yml -f docker-compose.staging.yml)
"${compose[@]}" config --quiet
"${compose[@]}" build
"${compose[@]}" up -d postgres
"${compose[@]}" run --rm backend npm run db:migrate
"${compose[@]}" exec -T postgres psql -U ezpos -d ezpos -f - < ezPosBackend/scripts/seed-trial-plan.sql
"${compose[@]}" up -d backend website pos
```

Use a dummy signup account and check that the app creates a session and opens
the dashboard. Create a business and confirm its trial and delegated POS access.
Check the Inventory Health readiness steps using that same staging database.
Validate the Caddy configuration in its built image. The loopback smoke
stack starts the application services without issuing public TLS certificates.
When verification is complete, stop the staging project with
`"${compose[@]}" down`. The commands above use a separate project name and
do not require access to production secrets or data.

## Backups

Nightly logical backup (add to host cron):

```bash
docker compose exec postgres pg_dump -U ezpos -Fc ezpos \
  > /backups/ezpos-$(date +%F).dump
```

Restore drill (verify quarterly on a scratch host):

```bash
docker compose exec -T postgres pg_restore -U ezpos -d ezpos --clean < backup.dump
```

Keep 30 days of dumps off-host. The database is the only stateful service
(no user uploads exist yet); regenerating the stack from git + `.env` is safe.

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
- **SSLCommerz**: set sandbox `SSLCOMMERZ_SANDBOX=true` first, make one real
  sandbox payment through the portal, then flip to `false` with production
  store credentials. The IPN URL the gateway needs is
  `https://api.ezpos.com/api/payments/ipn`.
- **Logs**: `docker compose logs -f backend` (errors + email delivery
  failures are logged, never surfaced to clients).
