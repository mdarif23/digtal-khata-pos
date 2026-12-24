# Using the ezPos Storefront API from a Custom Website

**New integrations** should start with [v2 commercial checkout](INTEGRATIONS-COMMERCE.md), the [OpenAPI reference](../apps/website/public/storefront.openapi.json) and the examples at `/developers`. V2 adds reviewed quotes, SSLCommerz payments, delivery zones, split COD and per-shipment payments, returns and exchanges. Keep your secret on the server.

## Legacy v1

This guide explains how to connect **your own website** (not the hosted
storefront) to ezPos: show products, check stock, and submit orders through
the public Storefront API v1, and receive order events via webhooks.

Everything here is verified against the backend code
(`apps/api/src/modules/storefront/`, `apps/api/src/modules/webhooks/`).

---

## 1. Prerequisites (all enforced server-side)

| Requirement | Where to set it | What fails otherwise |
|---|---|---|
| Plan feature `storefrontApi` ON | SaaS Admin → `/saas-admin/plans` → edit plan → Features (the **pro** plan ships with it; **basic** does not) | Key creation → 403 |
| Business mode `online_only` or `omnichannel` | Account → Integrations → mode selector | Every v1 call → 403 "not configured for online sales" |
| Subscription `active` or `trialing` | Account → Billing | Creation, reactivation and public usage require full access. Authorized list and revoke remain available during read-only access. |
| `advancedWebhooks` feature ON (only if you also want webhooks) | Same plans editor | Webhook endpoints → 403 |

---

## 2. Create your API keys

**Choose the environment first.** In Account → Integrations → I have a developer, choose Create sandbox key and add order access for checkout tests. A sandbox has ten synthetic units of variant 1 at BDT 250, isolated per key. Use only a fictional customer name. Reset clears its orders. Legacy test keys and live credentials can reserve real stock.

**Browser access.** Use a publishable key with the Authorization header and omit cookies. Catalog, category, brand and stock GET requests accept preflight from a browser. A restricted key must match the approved hostname or its subdomains. Keep checkout, status and after-sales calls on your backend.

**New websites** should use the [v2 instructions](../apps/website/src/app/developers/page.tsx) at /developers and the [OpenAPI contract](../apps/website/public/storefront.openapi.json). Request a quote, show the buyer the BDT total and send quoteToken within ten minutes, reviewedTotal, paymentMethod cod and a unique Idempotency-Key on checkout. Retry the identical payload with the same reference. Keep the order ID inside a trusted buyer session. The separate orders:manage scope allows a reasoned cancellation or a staff-reviewed return request. Choose New website and a branch on live issuance. Reuse the website ID to rotate its keys. Shared keys share orders. No v1 sunset date has been set.

The following guide covers v1 compatibility. Unknown order fields generate a warning in v1. V2 rejects them. Inventory requests beyond 200 unique IDs are truncated and flagged in v1 and rejected in v2.

1. Select the correct business. Open **Account → Integrations → I have a developer → Create API key**. The owner can grant `storefront.manage` to a trusted staff member. That permission also allows hosted store changes.
2. Name the website, enter the hostname without a protocol and choose an expiry. Browser access includes its subdomains. Leaving the domain blank allows any origin. Domain restrictions apply to the publishable key only.
3. Start with catalog and stock reads. Enable orders only if the server needs to submit and look up orders. Review the live data warning before issuing the key.
4. Save the secret in a server-side secret manager and dismiss it. If you lose it, issue a replacement, verify the new credential, then revoke the old one. In an emergency, revoke the compromised key immediately.
5. Check the key's last use after your first catalog request. Physical-only mode pauses keys. Returning online requires an explicit **Resume** on each valid key. Revoked or expired keys require replacement.

For an authenticated management client, the equivalent request is

```
POST /api/businesses/{businessId}/storefront/keys
Authorization: Bearer <your portal access token>
X-Business-Id: {businessId}
{ "name": "my website", "expiresInDays": 90, "allowedDomains": ["shop.example.com"], "acknowledgeLiveData": true, "scopes": ["products:read","inventory:read","orders:read","orders:write"] }
```

Response — **the secret is shown exactly once** (only a SHA-256 hash is
stored; losing it means creating a new key):

```json
{ "success": true, "data": { "id": 7, "publishableKey": "ezpos_pk_…", "secretKey": "ezpos_sk_…" } }
```

Two key types, and the backend enforces the split:

| | Publishable `ezpos_pk_…` | Secret `ezpos_sk_…` |
|---|---|---|
| Where it lives | In the browser (your React/Vue/HTML JS) | On your server only — never in browser code |
| Allowed scopes | `products:read`, `inventory:read` only, limited to selected scopes | Selected scopes only, including optional `orders:manage` for v2 |
| For | Catalog + stock display | Order submission + order status |
| Extra | Optional `allowedDomains` (max 10) — requests whose `Origin`/`Referer` doesn't match are rejected 403 | — |

Other key operations: `GET …/storefront/keys` (list), `POST …/storefront/keys/{keyId}/revoke`
(revocation is immediate — every request re-reads the key row).

---

## 3. Call the API

Base URL: `http://localhost:3000/api/v1/storefront` (backend).
Auth header on every call: `Authorization: Bearer ezpos_pk_…` or `ezpos_sk_…`.

All responses use the envelope `{ "success": true, … }`; failures are
`{ "success": false, "message": "…" }` with **no** `data` key.

### 3.1 Catalog (publishable key is enough)

```
GET /products?search=mug&categoryId=3&brandId=1&sort=price_asc&page=1&pageSize=20
GET /products/{productId}
GET /categories
GET /brands
```

- `sort` ∈ `newest | price_asc | price_desc | name`; `pageSize` max 50.
- Price sorting uses the lowest active variant price shown for one unit, including applicable website price lists. The server sorts before it paginates. For v2, supply positive integer page and filter IDs and a page size from 1 to 50. An invalid value or sort option returns HTTP 400.
- The website catalog includes active physical products without serial tracking. A specific product selection also limits the categories and brands the site can list. Selecting no products hides both directories. An unrestricted catalog retains the active business directories.
- List response: `{ success, products: [...], total, page, pageSize }`;
  single/category/brand responses use `{ success, data: ... }`.

### 3.2 Live stock (publishable key)

```
GET /inventory?variantIds=12,13,14
```

For a request that includes variant 12, 13 and an unknown ID, the response can look like this.

```json
{ "success": true, "data": { "availability": { "12": 5, "13": 0 }, "truncated": false } }
```

Use **variant IDs** and send up to 200 per request. V2 rejects empty, malformed and oversized lists with HTTP 400, including in the sandbox. Only sample variant 1 exists there. V1 can truncate a long list. Check the `X-Ezpos-Truncated` header before relying on the response.

Treat missing and zero quantities as unavailable. Availability accounts for active holds, stock buffers, eligible stock and channel allocations. Serialized products and assemblies that require component consumption cannot be sold through this API. A read or quote does not reserve units. Check the order response before confirming the sale to the buyer.

### 3.3 Submit an order (secret key, from your server)

```
POST /orders
Authorization: Bearer ezpos_sk_…
Idempotency-Key: 9f1c2a34-77ab-4c2e-9d30-1f6e0a55b123     ← REQUIRED, 8–120 chars
Content-Type: application/json

{
  "lines": [ { "variantId": 12, "quantity": 2 } ],
  "customer": { "name": "Karim Uddin", "phone": "01712345678", "address": "Dhanmondi, Dhaka" },
  "paymentMethod": "cash_on_delivery",
  "note": "Ring the bell twice",
  "externalOrderId": "my-site-1042",
  "locationId": 2
}
```

Rules and responses:

- `Idempotency-Key` is **mandatory**. Retrying the same key returns the same
  order with `"duplicated": true` — so network retries never create double
  orders. Generate one UUID per checkout attempt (retry the SAME one on
  timeout/5xx).
- `quantity` is an integer 1–999 per line; `variantId` must be a variant, not
  a product id.
- `paymentMethod`/`note`/`externalOrderId`/`locationId` are optional.
- `201` → `{ "data": { "orderId": 523, "invoiceNumber": "INV-…", "status": "pending", "total": "1450.00", "currency": "BDT", "duplicated": false } }`
- `409` → insufficient online stock (message names the variant) — show it and
  let the shopper adjust.
- `400` → serial-tracked items cannot be sold through the API; also
  batch-tracked items need available batches or you get the stock error.
- What happens inside: the order is created **pending** and the stock is
  **reserved** (two-phase). You (the merchant) confirm it in **Account →
  Orders**. Confirmation deducts stock. Cancellation releases the reservation. A stock hold can expire after 30 minutes while the order remains pending. Recheck availability before confirming and record payment only after verifying collection.

### 3.4 Order status (secret key)

```
GET /orders/{orderId}      →  { "data": { "id":523, "invoiceNumber":"INV-…", "status":"pending",
                                "paymentStatus":"unpaid", "fulfillmentStatus":"unfulfilled",
                                "total":"1450.00", "createdAt":"…" } }
```

Only orders created through channels `custom_storefront` / `woocommerce` are
visible here — POS sales are never exposed.

---

## 4. Recommended architecture for a custom website

```
Browser (shopper)                      Your server                    ezPos backend
─────────────────                      ───────────                    ─────────────
catalog/inventory  ── ezpos_pk_… ─────────────────────────────────▶  /products /inventory
checkout form ──────▶ POST /api/checkout ── ezpos_sk_… + Idempotency-Key ─▶ POST /orders
webhook receiver ◀──────────────────────────────────────────────────  POST your URL (signed)
```

1. Browser page loads catalog with the **publishable** key (optionally
   restricted with `allowedDomains` to your domain).
2. On checkout, the browser calls **your** server; your server validates the
   cart server-side and submits the order with the **secret** key.
3. You confirm/fulfill the order in the ezPos portal; your webhook receiver
   gets `order.created`, `order.paid`, etc. to update the customer's order
   page.

Minimal Node server for step 2 (Express):

```js
app.post("/api/checkout", express.json(), async (req, res) => {
  const idempotencyKey = req.body.checkoutToken; // one UUID per attempt, reused on retry
  const r = await fetch("http://localhost:3000/api/v1/storefront/orders", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.EZPOS_SECRET_KEY}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({ lines: req.body.lines, customer: req.body.customer }),
  });
  const body = await r.json();
  if (!body.success) return res.status(r.status).json(body); // 409 stock → show message
  res.json({ orderId: body.data.orderId, total: body.data.total });
});
```

---

## 5. Webhooks — get notified of order changes

1. Open **Account → Webhooks → Add endpoint** and use a public HTTPS URL. Choose a scope and subscriptions. A test environment never receives real orders.
2. Store the signing secret on your server. Verify the signature on the original request bytes. Follow the [receiver guide](/developers/webhooks) for runnable starters. Reject invalid sent times and clock skew over five minutes. Compare X-Ezpos-Signature-V2 in constant time with v2= plus lowercase hex HMAC-SHA256 of the exact X-Ezpos-Sent-At header, a period and the raw body.
3. On a signed sample return 204 with X-Ezpos-Confirmation set to hex HMAC-SHA256 of X-Ezpos-Attempt-Id using the signing key. Skip business actions. Activate after verification. Save live event IDs once in durable storage before acknowledging. Retries keep the event timestamp and ID.

4. There are up to five attempts. A failed request becomes eligible for retry after 30, 60, 120 and 240 seconds respectively. Processing can take longer when workers are busy. The final failure appears in **Account → Webhooks → Delivery history**.
   `POST …/webhooks/{endpointId}/test` sends a subscribed sample event to
   verify your wiring end to end.

---

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| 401 "A storefront API key is required" | Missing/garbled `Authorization: Bearer` header | Send the full `ezpos_pk_/ezpos_sk_` value |
| 401 "invalid or has been revoked" | Key revoked, or secret mistyped (hash never matches twice) | Create a new key |
| 403 "does not have the 'orders:write' scope" | Used the publishable key for orders | Publishable keys can never order — use `ezpos_sk_…` from your server |
| 403 "origin is not allowed" | `allowedDomains` set and the site's Origin doesn't match | Add the exact domain, or clear the restriction |
| 403 "not configured for online sales" | Business mode is `physical_only` | Account → Integrations → switch mode |
| 400 "Idempotency-Key header … required" | Header missing or shorter than 8 chars | Send a UUID |
| 409 insufficient online stock | Not enough sellable stock after reservations | Restock or lower quantity; message names the variant |
| 429 | >600 requests/min on one key | Raise `STOREFRONT_RATE_LIMIT_PER_MINUTE` on the backend, or back off |
| Webhook never arrives | `JOBS_ENABLED` off, receiver not 2xx, or feature not on plan | Backend jobs must run for deliveries to be processed; check the deliveries tab |

## 7. Localhost notes

- All URLs above assume the backend on `http://localhost:3000`.
- New keys are labeled `live`. A legacy `test` label does not isolate inventory, orders or payments.
- Rate limiting is in-memory per backend process — restarting the backend
  resets counters (dev convenience, known production limitation).
