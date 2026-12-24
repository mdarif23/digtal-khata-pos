# Security Model

This guide covers the hosted stack. Enforce access at the server.
Frontend gating helps users navigate. Review the [deployment
runbook](DEPLOYMENT.md) before changing network boundaries or storage.

## Identity & sessions

- Argon2id password hashing (`@node-rs/argon2`); constant-time dummy-hash
  comparison on unknown emails so failed logins do not leak existence.
- 15-minute JWT access tokens (memory-only client-side) + opaque refresh
  tokens stored SHA-256-hashed, delivered as HttpOnly cookies scoped to
  `/api/auth`, rotated on every refresh with a 30s reuse grace; reuse after
  grace revokes ALL of the user's sessions. Password reset and password
  change revoke every session.
- Email verification + password-reset tokens are single-use, hashed at
  rest, and expire. Forgot-password responds identically whether or not the
  account exists (no enumeration).

## Tenancy

- The business selector (`x-business-id` header / `:businessId` param) is a
  hint, never proof: every request re-loads the caller's active membership,
  effective permissions (union across roles), and subscription state from
  the database. A suspended business blocks all member access
  (`BUSINESS_SUSPENDED`).
- Composite foreign keys (`id, business_id`) make cross-tenant row
  references impossible at the schema level.
- The [tenant isolation suite](../ezPosBackend/src/test/isolation.integration.test.ts)
  checks cross-tenant access.

## Plans & entitlements

- See [entitlements](../ezPosBackend/src/services/entitlements.ts) and the
  [subscription service](../ezPosBackend/src/modules/subscriptions/subscription.service.ts).
  Limit assertions run
  inside the caller's transaction with a per-business advisory lock.
- Subscription lifecycle transitions exist in exactly one service; every
  transition writes a `subscription_events` audit row. Admin mutations also
  write `saas_admin_audit`.

## Payments

- The browser never receives gateway credentials; checkout sessions are
  created server-side.
- Activation happens only in `verifyAndActivate()`: server-side validation
  of the gateway's `val_id` + amount comparison against the stored invoice.
  The success redirect proves nothing; duplicate IPNs are idempotent.
- `PAYMENT_PROVIDER=mock` is refused at startup in production.

## Admin panel

- `/api/saas/*` requires `users.platform_role = 'platform_admin'`
  (Super Admin). This is an account-level role, deliberately separate from
  business RBAC; granular `saas.*` roles are future work.

## Transport & headers

- [Caddy](../infrastructure/caddy/Caddyfile) terminates TLS. The wildcard certificate uses
  DNS-01. Custom hostnames must pass the backend's on-demand TLS check.
  Redact query strings for the ask endpoint because they carry the shared
  token. Restrict access to DNS credentials and certificate volumes.
- [Compose](../docker-compose.yml) sets `TRUST_PROXY=1` for the
  [API](../ezPosBackend/src/server.ts). Keep the API behind one trusted
  proxy. Direct access could let clients influence IP-based limits.
  Review forwarding rules when adding a load balancer or CDN.
- [POS Nginx](../pos/nginx-spa.conf) serves the SPA inside the network.
  [Legacy edge Nginx](../infrastructure/nginx/ezpos.conf) is retained for rollback.
- API responses carry `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`.

## Rate limits (per IP, in-memory)

| Endpoint | Limit |
|---|---|
| register / login / forgot / reset / resend-verification / change-password | 20 / 15 min (`AUTH_RATE_LIMIT_MAX`) |
| refresh | 60 / 15 min |
| contact form | 5 / hour |

## Omnichannel / storefront API (Phase 9)

- Storefront API keys: publishable keys are public but catalog-only and
  optionally domain-restricted; secret keys are SHA-256 hashed, shown once,
  and required for order submission. Keys are business-scoped at the query
  level — a catalog never returns another business's products.
- Storefront orders use server-side prices and transactional inventory
  locks to serialize competing reservations. Offline reconciliation can
  still produce stock conflicts. See [known limitations](#known-limitations).
- WooCommerce credentials are AES-256-GCM encrypted
  (`INTEGRATION_ENCRYPTION_KEY`); write-only from the API.
- Inbound WooCommerce webhooks: HMAC-SHA256 signature over the raw body +
  URL token routing + replay protection via order mappings.
- Outbound webhooks: signed `X-Ezpos-Signature` headers, per-endpoint
  secrets, retry with backoff, dead-letter visible in the portal.
- Integration entitlements (`storefrontApi`, `woocommerceIntegration`,
  `advancedWebhooks`, store/webhook limits) are enforced at every entry
  point; expired entitlements pause sync without hiding historical data.

## Uploads and storage

- Keep product media in the backend's private `product-media` volume.
  Portal storefront uploads use presigned PUTs. Restrict upload CORS
  to the approved origins and verify object metadata at registration.
- The MinIO initializer grants anonymous download access to `S3_BUCKET`
  and removes anonymous access to the separate `S3_BACKUP_BUCKET`.
  The CDN proxies MinIO with public cache headers. Keep sensitive objects
  out of public media and use a separate private, non-caching path for
  evidence. Verify anonymous reads fail for private objects.
- Protect storage credentials and restore keys. Follow the [backup
  security review](backup-restore/SECURITY_REVIEW.md) for recovery data.

### Expense attachments

**Rollout blocker for the default Compose configuration.** The
[expense attachment service](../ezPosBackend/src/modules/expenses/expenses.attachments.service.ts)
uses the [storage helper](../ezPosBackend/src/services/objectStorage.ts)
without specifying a private bucket. Its default is the same `S3_BUCKET`
that [MinIO initialization](../docker-compose.yml) configures for anonymous
media downloads. A signed link does not restrict an already public object.
This is a configuration finding. No deployed bucket was inspected.

Keep real attachments out of this configuration. The API and storage
owners must separate private upload, metadata and download operations
from public media, review existing object access and cache policies, and
plan a verified migration for any existing records. Before enabling the
feature, test synthetic files with the intended policies. Require
anonymous and unrelated-tenant access to fail, authorized reads to work
and expired links to fail. Verify storefront images still load publicly.

## Known limitations

- In-memory rate limiting and the in-process scheduler assume a single
  backend instance. Both are documented; fix before scaling horizontally.
- Storefront rate limiting is also in-memory (per backend instance).
- A replay of a previously accepted offline sale can require a negative
  stock adjustment. Review affected stock and reservations before
  promising fulfillment. Keep the original receipt for reconciliation.
- Refund processing through the gateway is not implemented; refunds are a
  Phase-8 reconciliation item.
- SSLCommerz integration follows the documented sandbox API but must be
  exercised with sandbox store credentials before production launch.
