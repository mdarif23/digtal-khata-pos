# Commercial website checkout and operations

Use [Account → Integrations](http://localhost:3001/account/integrations) to manage sites, [/developers](http://localhost:3001/developers) for examples and [OpenAPI](../ezPosWebsite/public/storefront.openapi.json) for the route reference. The local links assume the website runs on port 3001. API requests go to your backend origin.

For connection, stock, payment and delivery problems, see [Store checks in English and Bangla](INTEGRATIONS-STORE-CHECKS.md).

### Choose a setup path

Open **Guided setup** in Integrations and choose a sales channel. Keep the counter option selected if staff also sell in person. The checklist recommends a business mode and shows the next action. Previewing the recommendation does not change the business. Review any change in **Business mode**.

For WooCommerce, confirm the branch, connect a dedicated read/write key and check signed delivery. A green connection by itself does not prove order notifications work. For a custom site, create a sandbox key, try a sample request and refresh the dashboard to check its recorded use. A live key is a separate decision.

### Run a sample checkout

Open [Developer documentation](http://localhost:3001/developers) and download the Next.js shop or PHP and Laravel example. Follow the README inside the ZIP. Create a dedicated sandbox key with products:read, orders:read and orders:write. The example uses one fictional buyer and cash on delivery. It cannot collect payment or fulfill an order. Keep the secret on your server.

For the shop, choose two notebooks and review the BDT 500 quote. Confirm once, then refresh the order status. Expect pending and unpaid. A second visit shows eight units remaining if the key was new. Recover an interrupted checkout in the original tab. A sandbox reset removes all sample orders for that key.

Read [Store monitoring and reconciliation](INTEGRATIONS-OPERATIONS.md) for page alerts, incident reports, order conflicts and settlement checks.

### বাংলায় নমুনা অর্ডার

[ডেভেলপার পাতা](http://localhost:3001/developers) থেকে Next.js অথবা PHP ও Laravel-এর নমুনা ডাউনলোড করুন। ZIP খুলে README অনুসরণ করুন। আলাদা স্যান্ডবক্স কী তৈরি করুন। পণ্যের তথ্য পড়া, অর্ডার পড়া ও নতুন অর্ডার তৈরির অনুমতি দিন। গোপন কী সার্ভারে রাখুন।

দুটি খাতা বেছে মোট ৫০০ টাকা দেখালে নমুনা অর্ডার নিশ্চিত করুন। এটি ক্যাশ অন ডেলিভারির অনুশীলন। কোনো টাকা নেওয়া হবে না, পণ্যও পাঠানো হবে না। অর্ডার চলাকালে সংযোগ বিচ্ছিন্ন হলে একই ট্যাবে আবার চেষ্টা করুন। নতুন কী দিয়ে শুরু করলে আটটি খাতা বাকি থাকবে। স্যান্ডবক্স রিসেট করলে ওই কী দিয়ে তৈরি সব নমুনা অর্ডার মুছে যাবে।

[স্টোর পরিচালনা ও হিসাব যাচাই](INTEGRATIONS-OPERATIONS.md) থেকে সিঙ্ক, পেমেন্ট এবং ফেরতের অমিল সমাধানের নির্দেশনা দেখুন।

### Explore the API

In the [API explorer](http://localhost:3001/developers#explorer), choose a route, check its required scope and enter a sample ID if prompted. Select Node.js, Next.js, PHP or Laravel and copy the server example. The explorer runs offline. The snippets use server configuration so the browser never needs your secret.

Start with a product lookup. For an order, get a fresh quote and replace both the total and token. Use the same order reference on retries. Try **Submit demo order** twice in the simulator, change the quantity and retry again. The reused reference should produce a conflict and the original reservation should remain intact. **Reset simulation** clears only the in-page sample. The authenticated sandbox has its own stock and reset control.

A request marked for staging contains a deliberately invalid environment placeholder. Use only an isolated staging business with synthetic records for unsupported sandbox operations. Configure Laravel's services.ezpos.url and services.ezpos.secret on the server. Next.js examples belong in server-only modules. Keep credentials and customer records out of client responses and browser logs.

### Read key usage

Each key pair shares a minute window. The dashboard shows requests counted in that window and the configured limit, including its reset time when active. Refresh for a new snapshot. The lifetime counter records authenticated requests after account and domain checks, including requests that later fail a route check. The limiter runs earlier and can count rejected attempts. Historical requests missing from earlier versions cannot be recovered from this counter. When a request returns HTTP 429, honor Retry-After and keep the original request identity.

### Developer downloads

Use the [Node.js server client](../ezPosWebsite/public/ezpos-storefront.mjs) or [Postman sandbox collection](../ezPosWebsite/public/ezpos-sandbox.postman_collection.json). Both send `X-Ezpos-Environment: sandbox` by default. This backend rejects keys from a different environment. The interactive preview at [/developers](http://localhost:3001/developers) runs offline. Use the sandbox collection with a dedicated sandbox key to test the backend. Define `backend` as the API origin without a trailing slash and keep `sandboxKey` in your private environment. Never publish a populated environment. Use a new reference only for a new purchase.

## 1. Prepare a website

1. Choose Online only or Physical + online. Verify the subscription includes the Storefront API and there is a free connected store slot.
2. Under **I have a developer**, start with a sandbox key. Try the fictional buyer and variant 1 from the developer page. Sandbox data covers basic COD, catalog, quote, order, lookup and retries. Use a separate staging business and a test payment provider for advanced flows.
3. On the target business choose **Create API key → New website** and its stock branch. An existing site must reuse its website when rotating keys. Set an expiry and browser domain. Keep the secret in your merchant server. Store the checkout ID, order IDs and customer session together there. Check the customer’s ownership on every request. A secret authorizes the website across its customers.
4. Open **WooCommerce & websites → Connected stores → Review catalog & stock settings**. Select products, price mode and safety stock. The owner can configure fees, tax, an optional expiring promotion, an HTTPS return website and extra stock branches. New fees or tax require v2 checkout. Migrate existing sites before enabling them.
5. Review a sample calculation with the owner. For two ৳100 units and a 10% coupon the discounted subtotal is ৳180. A 5% tax adds ৳9. A ৳20 delivery fee brings the total to **৳209**. Discounts and tax round per line to poisha. The free delivery threshold applies to discounted goods before tax per shipment.

Only the business owner can manage a shared live key. Staff with API key permission can manage a dedicated website only when assigned to its primary branch, every configured fulfillment branch and every branch with a past invoice on that site. Removing a branch from routing does not remove its history. If a website is missing, ask the owner to review the assignments. Existing keys keep working until suspended, revoked or expired.

| Key scope | What your site can do |
| --- | --- |
| products:read, inventory:read | Read the catalog and primary branch availability. A restricted publishable key can perform these reads. |
| orders:write | Request reviewed quotes and place orders with a server secret. |
| orders:read | Fetch the shipment group or individual order, payment, items, tracking, refunds and exchange history. |
| payments:write | Start SSLCommerz checkout on a dedicated site. Requires orders:write. |
| orders:manage | Request eligible cancellations, returns or exchanges from your authenticated backend. |

## 2. Quote, review and submit

Use the base path `/api/v2/storefront`. Send `Authorization: Bearer <server-secret>` and JSON. For orders and exchanges use an `Idempotency-Key` of 8–120 characters generated and retained by the merchant server. Keep references unique across the business. An interrupted request should be retried with the same reference and unchanged body.

```js
// Server-side example. Replace the variant with an active item in your test site.
const root = process.env.EZPOS_API_URL + "/api/v2/storefront";
async function request(path, body, reference) {
  const res = await fetch(root + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + process.env.EZPOS_SECRET_KEY,
      "Content-Type": "application/json",
      ...(reference ? {"Idempotency-Key": reference} : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store"
  });
  const reply = await res.json();
  if (!res.ok) throw Object.assign(new Error(reply.message), {status: res.status});
  return reply.data;
}
const cart = {
  customer: {name: "Demo buyer", email: "buyer@example.com",
    phone: "01700000000", address: "Demo road, Dhaka"},
  lines: [{variantId: 12, quantity: 2}],
  paymentMethod: "cod"
};
const quote = await request("/quote", cart);
// Save the cart and quote in the shopper's session. Show the final total.
// Only on explicit buyer confirmation, using that saved session:
async function place(saved, reference) {
  return request("/orders", {...saved.cart,
    reviewedTotal: saved.quote.total, quoteToken: saved.quote.quoteToken}, reference);
}
```

Optional `couponCode` goes in both requests. The promotion code is 3–32 letters, digits, hyphens or underscores. The token expires in ten minutes and binds the cart, website key and calculated amounts. Quotes reserve no stock. Show a fresh quote after expiry, a changed fee or a routing conflict. Never bypass a 409 by creating an unrelated reference for the same purchase. Respect 429 and retry temporary outages with backoff. Reconcile any uncertain payment before starting another attempt.

## 3. Accept an online payment

* The operator sets `INTEGRATION_ENCRYPTION_KEY` and a publicly reachable HTTPS `BACKEND_URL`. Keep secrets out of client code and logs. Configure a test business in a separate non-production environment. A local mock checkout moves no money.
* As business owner, open **WooCommerce & websites → Review catalog & stock settings → Set up SSLCommerz** for your custom website. Confirm the displayed mode. Enter the merchant Store ID and Store password and save. Use sandbox credentials in staging and live credentials only in production. The encrypted account belongs to this business and is shared with its POS and other custom websites. If the business already has an account, this screen shows its status and cannot replace it. A disabled or incompatible account blocks payments. Ask the administrator to check that account.
* Saving credentials does not verify them. In staging, complete a provider sandbox checkout, match the transaction to the invoice and test a refund before opening payments. Verify public callback delivery separately. New website payments never fall back to the platform’s SSLCommerz account. Existing payments require the original account for verification and refunds. A change of merchant identity invalidates outstanding prepaid quotes. Review a new quote before placing an order.
* Enter the exact HTTPS origin such as `https://shop.example.com` without a path. Leave it blank to disable new online payments. Select payment access on the dedicated server key. Send `paymentMethod: "sslcommerz"`, a phone number and email in both quote and order.
* Save the order ID first. Redirect to `data.payment.gatewayUrl` before `expiresAt`. Handle the provider return at `/orders/pay/return?sale=<orderId>`, including failure and cancellation. Use the authenticated session to check ownership. The buyer may close this page.
* The backend receives `/api/payments/ipn`, verifies the provider response and checks transaction, amount and currency. Query `GET /orders/{orderId}` until the order is confirmed and paid. Do not fulfill from a browser redirect. A duplicate notification cannot post a second receipt. A verified late capture appears as `payment.status = review`. Check the original transaction in the provider account, confirm the stock outcome and arrange a refund if due. Under Online orders → Storefront actions record the provider reference only after verifying the external refund. This closes the exception and changes the public payment status to refund_verified. Recording a reference does not send funds.

### Missing notification

Under **Review catalog & stock settings → Payment notification missing?**, the business owner can enter the numeric website order ID. This action checks the original SSLCommerz transaction. A confirmed capture can mark the order paid and commit stock. There is no new charge. A lookup without a verified payment does not authorize fulfillment. For a late or disputed transaction, keep delivery on hold and check the order in POS.

## 4. Delivery areas and multiple branches

Call `GET /shipping-options` with `orders:write`. When `zones` is empty, omit `shippingArea` and use the standard rate. Otherwise let the buyer choose a listed area. Include its exact `area` as the top-level `shippingArea` in both requests, alongside `customer.address`. Both single and split carts support this field. An unknown or missing required area fails checkout. The area name is a buyer selection. Staff should check that it matches the delivery address before dispatch. The quoted fee and estimated days come from the owner’s settings. The free threshold applies to the discounted subtotal per shipment. A null threshold disables free delivery.

Configure up to 50 areas under **Website checkout**. Enable this only when the merchant server supports area selection. POS uses the stored area when building the Steadfast address. Use the individual order status to read the courier, tracking number and expected delivery date once dispatched.

### Split fulfillment

Select up to seven extra active branches in priority order. The primary branch fills first. Use `POST /split/quote` with the COD or prepaid cart including name, phone and delivery address. Omit locationId, note and externalOrderId. The primary inventory endpoint shows one location. The split quote checks all selected branches.

Show each shipment’s items, fees and total alongside the combined total. After confirmation use `POST /split/orders` with the same cart plus reviewedTotal, quoteToken and the idempotency header. All branch invoices and stock holds commit together. Save the checkoutId and shipment orderIds. Track `GET /split/orders/{checkoutId}`. Each invoice has its own stock, delivery, COD collection, cancellation and refund. Cancelling one leaves others intact. The original checkout total records the reviewed purchase. Use current shipment balances for collection.

### Prepaid shipments

Use `paymentMethod: "sslcommerz"`, the buyer’s email, a configured return origin and `payments:write`. Tell the buyer before confirmation that there will be **one payment per invoice**. The quote returns `paymentPlan: "per_shipment"`. The initial order request reserves all invoices without opening the gateway.

```js
const quote = await shop.splitQuote(cart);
// Persist the buyer session, original reference, cart and quote.
// Submit after the buyer confirms the amounts.
const group = await shop.split(cart, quote, reference);
// On a separate buyer action, verify ownership and select an unpaid invoice.
const invoice = group.shipments[0];
const checkout = await shop.payShipment(cart, quote, reference, invoice.orderId);
// Redirect to checkout.payment.gatewayUrl and poll shop.order(invoice.orderId).
```

The last call repeats `POST /split/orders` with the original reviewed payload and idempotency reference plus `payShipmentOrderId`. Retry the same invoice to recover an active link. Check the invoice amount, status and expiry before offering payment. One payment never covers a sibling shipment. Expired or cancelled invoices need separate handling. If the buyer declines the remaining payments, cancel eligible unpaid invoices and check any paid invoices individually before dispatch or refund. A single combined charge with cross-branch allocation is outside this flow.

## 5. Returns and exchanges

After payment and delivery or pickup, look up the invoice’s saleItemId values. Send a unique reference to `POST /orders/{orderId}/exchanges` with the complete lines being returned.

```json
{
  "returns": [{"saleItemId": 42}],
  "replacements": [{"variantId": 18, "quantity": 1}],
  "reason": "damaged"
}
```

Reasons include damaged, wrong_item, quality_issue, customer_request and other. HTTP 202 opens staff review. No replacement is reserved. Track the request under `data.exchanges`. For a return without a replacement use `POST /orders/{orderId}/returns` with a written reason.

In POS open **Online orders → order details → Website exchanges**. Verify the invoice and inspect the goods. Decline with a reason or review the requested items, choose the stock disposition, and record any collection or refund. Damaged goods cannot be restocked. Review provider payouts separately. Only authorized staff at the correct location can settle. The staff API uses `GET /api/businesses/{businessId}/orders/{orderId}/exchanges`, `POST …/exchanges/{requestId}/decline` and `POST /api/sales/{orderId}/exchange` with the websiteExchangeId and an idempotencyKey. The POS handles approvals.

## 6. WooCommerce and nightly operations

Use **Store operations** to filter the current snapshot by payments, orders, inventory, or connection and sync. A store can appear in more than one group. Choose **Investigate** to focus its settings and activity. Review the source record first. The queue offers a retry only when the server confirms it is safe. An uncertain refund needs manual verification.

For a payment mismatch, compare the bank reference and invoice, then use the owner payment recheck if a callback was missed. For stock, verify the variant, branch, active reservations and buffer before exporting. Check **Recent changes** for the latest six integration actions if you have audit access. Use **Refresh** after recovery. A previous nightly report stays visible until a new cycle finishes.

In **WooCommerce & websites**, use **Check WooCommerce connection** to check product and order reads, the active topics and callback addresses of both WooCommerce webhooks and whether a signed delivery has ever arrived. Send an actual staging order to test current delivery. Reconnect on the same stock branch if credentials must be replaced.

**Review catalog & stock settings** supports name and SKU search across pages. Keep all active products or select up to 5,000 individual items. The owner can include active top-level categories when publishing new products. Existing listings retain their categories. If an item needs review, compare the SKU and existing listing before retrying. Correct the conflict or exclude it from the selection. Existing remote listings are never deleted by excluding a product.

**Monitor sync queue** refreshes every 30 seconds while visible. It shows current queued and running work, completed and failed counts for the previous day, up to 25 recent or active tasks, and up to 20 products needing review. A delayed job indicates an expired lease or a queue overdue by ten minutes. Inspect worker availability and sync history. Retry only when the underlying cause has been corrected. This control never repeats a refund, customer export or full product publication.


Run the worker with `JOBS_ENABLED`. It checks each minute for connected sites due since 02:00 Asia/Dhaka and schedules up to 100 per tick, once per site and day. A restart catches up the latest due boundary. Each report is observational. Review the latest result under Connected stores. A failed scan needs investigation even if the issue count is empty.

* Compare outstanding holds, ledger captures, excess refunds, split invoice totals, exchanges open over 24 hours, failed notifications and dead sync jobs. Check recent payment references against provider lookup when supported. This covers transactions aged 30 minutes to 48 hours, with overlap across nights. Reconcile longer outages, fees and bank deposits against provider statements separately.
* WooCommerce scans orders, products and mapped variations in pages of 100. Check unmatched or absent order links, amount and cancellation differences, SKU, regular price, stock and missing listings. Investigate historical pre-connection orders before importing anything. A scan stops on malformed pages or the 10,000-page safety limit per resource.
* Counts include every finding. The report includes up to 30 example IDs. Verify the source record before adjusting stock or money. The report never posts receipts or exports corrections. Use the [rollout guide](INTEGRATIONS-ROLLOUT.md) for pauses and recovery.

## 7. Verification and limits

Apply the reviewed schema through `0235_website_payment_accounts` before running the new worker or API. In a disposable, seeded PostgreSQL database named `ezpos_test` on loopback use the backend integration test environment with `NODE_ENV=test`, `INTEGRATION_TESTS=1` and `PAYMENT_PROVIDER=mock`. Use throwaway credentials and encryption keys. The test creates synthetic businesses.

```powershell
# From ezPosBackend with the isolated test environment already selected
node scripts/storefront-reference.mjs
node --import tsx scripts/channel-browser-check.mjs
$env:CHANNEL_LOAD="1"
$env:CHANNEL_LOAD_ROUNDS="12"
$env:CHANNEL_LOAD_CONCURRENCY="16"
./node_modules/.bin/tsx.cmd --test --test-force-exit --test-name-pattern "commercial mixed load" src/test/storefront.integration.test.ts
```

### Local results on 13 December 2026

The [Phase 10 audit](INTEGRATIONS-PHASE-10.md) records the latest branch permission, payment account and rollback tests. The [new load run](INTEGRATIONS-PHASE-10-LOAD.json) repeated the 6,240-request workload with zero overselling or duplicate sales. Checkout p95 ranged from 437 to 1,287 ms per round. Compilation overlapped the first rounds.

### Earlier baseline

| Check | Result |
| --- | --- |
| Backend | 201 passed across 20 suites, including the 20,000-product catalog. After the final refund review change, all 24 storefront and WooCommerce checks passed again. These tests overlap. |
| Website and POS | 54 website tests and 25 POS online order tests passed. The exchange dialog submitted the requested lines and a ৳40 difference. |
| Chromium | English and Bangla dashboard at narrow width, key lifecycle, CORS catalog read, sandbox requests from OpenAPI and saved website checkout settings all passed locally. |
| Contract and build checks | 21 versioned API routes checked. TypeScript passed in the backend, website and POS. Website lint passed for the selected files. The POS lint configuration covers JavaScript only, so the four involved TSX files were checked with a TypeScript parser and React Hooks rules. |
| Reconciliation | Two workers scheduled one run. A simulated Woo store returned 101 unlinked orders, a stock difference and a price difference. A corrected fixture passed the following day. The simulated transaction lookup detected a mismatched reference. |

Run only one instance of the hosted storefront suite per disposable database. Its setup clears prior hosted-store fixtures, which can invalidate another instance’s subscription during a run. Mock payment tests use order-specific validation IDs so an earlier order’s reference cannot be reused.

[Local benchmark by round](INTEGRATIONS-LOAD-RESULTS.json) used 16 concurrent clients, with each round running 240 reads, 100 quotes, 100 checkout attempts against 80 available units and 80 retries in sequence by request type. Across 12 rounds there were 6,240 requests, 960 accepted orders, 240 expected stock conflicts, 960 successful retries and zero duplicate sales. The 59.402 seconds of measured batches exclude fixture setup. Checkout p95 ranged from 399 to 909 ms across rounds. The measurements cover local Express and PostgreSQL 18 with synthetic stock. They do not establish production capacity, payment gateway latency or multi-hour endurance.

Before live rollout, run the real provider sandbox and a staging WooCommerce store through payment, cancellation, refunds, missed notifications, real shipping, statement matching and a production-sized catalog scan. Keep provider and worker monitoring active through a full reconciliation cycle.
