# Storefront Platform — Deployment Runbook

Covers the hosted-storefront platform pieces on top of the base stack in
[the deployment runbook](DEPLOYMENT.md). Read that first for the
isolated staging instructions and rollout restrictions.

## 1. DNS records (at your DNS provider)

| Record | Name | Value | Purpose |
| --- | --- | --- | --- |
| A | `ezpos.com` (and `www`) | server IP | Platform site |
| A | `api.ezpos.com` | server IP | Backend |
| A | `app.ezpos.com` | server IP | POS app |
| A | `cdn.ezpos.com` | server IP | Media CDN (MinIO reads) |
| A | `ezpos.store` | server IP | Storefront apex (redirects/landing) |
| A | `*.ezpos.store` | server IP | ALL tenant subdomains (one record serves every store) |

Customer custom domains: the customer adds a `CNAME` from
`www.theirdomain.com` → `<their-subdomain>.ezpos.store` (or an A record to
the server IP) and a TXT record `_ezpos-verify.<their-domain>` with the
token shown in the portal. The portal walks them through both steps.

## 2. Environment

Add to `.env` (see `.env.production.example`):

- `STOREFRONT_RENDERER_TOKEN` — shared secret between backend, renderer and
  the edge (`openssl rand -hex 48`).
- `STOREFRONT_BASE_DOMAIN` — defaults to `ezpos.store`.
- `S3_*` + `MINIO_*` — object storage (MinIO runs in compose).
- `ACME_EMAIL` — certificate notice email.
- `DNS_PROVIDER_API_TOKEN` — API token at your DNS provider with DNS edit
  rights on `ezpos.store` (wildcard certificate, DNS-01 challenge).
- `CADDY_DNS_PLUGIN` — only if your provider is not Cloudflare.

## 3. Caddy DNS provider plugin

The edge image is built with a DNS-01 plugin (required for the wildcard
certificate; HTTP-01 cannot prove `*.ezpos.store`). Default: Cloudflare.
For another provider set `CADDY_DNS_PLUGIN` and the matching env token, e.g.:

| Provider | Plugin | Token env |
| --- | --- | --- |
| Cloudflare | `github.com/caddy-dns/cloudflare` | `CLOUDFLARE_DNS_API_TOKEN` |
| DuckDNS | `github.com/caddy-dns/duckdns` | `DUCKDNS_API_TOKEN` |
| Route 53 | `github.com/caddy-dns/route53` | AWS creds |
| DigitalOcean | `github.com/caddy-dns/digitalocean` | `DO_AUTH_TOKEN` |

Non-Cloudflare providers need a matching `tls dns <provider>` line in
`infrastructure/caddy/Caddyfile` — adjust it when changing the plugin, and pass the token
env through the `caddy` service in `docker-compose.yml`.

## 4. Deployment and recovery

1. Follow the [operations runbook](ONLINE-STORE-OPERATIONS.md). Save the current revision, environment, database backup and media. If an existing container holds product images under /home/node/.ezpos/media, copy them out and seed the private product-media volume **before replacing it**. Verify the service account can read and write it. This volume is separate from the public media bucket.
2. Check Compose configuration and build the application and Caddy images. The renderer token is supplied at runtime. The default Caddyfile uses ezpos.store for hosted shops and cdn.ezpos.com for MinIO. Keep both Next builds and backend domains aligned. Supply per-store advertising credentials only in a private backend environment override when qualified.
3. Start PostgreSQL and object storage, verify bucket initialization and run `docker compose run --rm backend npm run db:migrate`. Compare the applied migrations with the [Drizzle journal](../ezPosBackend/drizzle/meta/_journal.json) from the selected release before starting the updated scheduler or serving traffic.
4. Start application services and test in staging. Before the edge cutover, verify ports, certificate issuance and DNS. Keep the earlier edge configuration and volumes available. The current Compose file supplies Caddy. Reverting to a legacy nginx deployment requires the previous manifest and certificate configuration.
5. Test the platform, customer subdomain, unassigned host, image upload, checkout and callback routing. Enable intake only after support and reconciliation checks pass. Use the rollback steps in the runbook if a gate fails.

## 5. Tenant domain lifecycle (what happens automatically)

1. Customer creates a store → subdomain `<name>.ezpos.store` is reserved,
   served by the wildcard cert immediately after publish.
2. Customer adds a custom domain → backend issues a TXT verification token
   and the portal shows DNS instructions.
3. Customer clicks **Verify** → backend checks DNS. Verified ≠ connected.
4. First HTTPS visit → Caddy asks the backend (`/api/internal/tls/ask`,
   token-authenticated) which allows only VERIFIED domains → on-demand
   certificate issued → the renderer reports issuance back
   (`/api/internal/storefront/ssl-reported`) → portal badge becomes
   **Connected** (verified + SSL issued). Anything less shows honest
   intermediate states.
5. Primary domain selection: every non-primary host of a tenant 301s to the
   primary (handled in the renderer proxy).
6. Suspension (platform admin or subscription expiry): resolution stops →
   parked page; data retained; reactivation restores instantly.

## 6. Media pipeline

The backend uses S3_ENDPOINT internally for metadata checks. Set S3_MEDIA_BROWSER_ENDPOINT to a browser-visible origin without a bucket path, such as https://cdn.ezpos.com. S3_PUBLIC_BASE_URL must include the public bucket for path-style MinIO reads, for example https://cdn.ezpos.com/ezpos-media. Verify a signed PUT with the exact content type, then registration against HEAD metadata and a public read.

- Portal uploads go **directly** browser → MinIO via presigned PUT.
  Set `MINIO_CORS_ALLOW_ORIGIN` in the environment file. Compose maps
  it to MinIO's `MINIO_API_CORS_ALLOW_ORIGIN`. Include the portal origin.
- Public reads: `cdn.ezpos.com → minio:9000` with immutable cache headers;
  the bucket has an anonymous download policy (set by the `minio-init`
  one-shot service).
- Keep backups and evidence in a separate private bucket. The [security
  guide](SECURITY.md#uploads-and-storage) describes access checks.
- Migrating to Cloudflare R2/S3 later: point `S3_*` env at the provider and
  repoint the CDN host — no code changes.

## 7. Monitoring checklist

- `docker compose logs caddy` — certificate issuance errors, ask-endpoint
  failures.
- `docker compose logs storefront` — resolution failures (backend down
  shows as parked pages: alert on parked-page rate).
- Backend `/healthz` — DB liveness (Caddy has no backend health gating;
  a DB outage surfaces as renderer errors).
- Certificate expiry: Caddy renews automatically; wildcard renews via
  DNS-01 30 days before expiry.
