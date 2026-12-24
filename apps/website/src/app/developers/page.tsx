import { Library } from "./library";
import { ApiExplorer } from "./api-explorer";
import { StorefrontPlayground } from "./storefront-playground";
import type { Metadata } from "next";
import { Container } from "@/components/ui/container";

export const metadata: Metadata = {
  title: "Developer documentation",
  description:
    "Build a custom storefront on the ezPos Storefront API: authentication, products, inventory, orders, and webhooks.",
};

function Code({ children }: { children: string }) {
  return (
    <pre className="mt-3 overflow-x-auto rounded-xl bg-slate-900 p-4 text-xs leading-5 text-slate-100">
      <code>{children}</code>
    </pre>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-12">
      <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
      <div className="mt-3 space-y-4 text-sm leading-6 text-slate-600">{children}</div>
    </section>
  );
}

export default function DevelopersPage() {
  return (
    <section lang="en" className="py-10 sm:py-14">
      <Container className="max-w-4xl">
        <p className="text-sm font-semibold uppercase tracking-wide text-indigo-600">Developers</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-slate-900">Developer documentation</h1>
        <p className="mt-4 text-base leading-7 text-slate-600">
          Build a custom storefront on top of ezPos. The API exposes your product catalog and
          online-available stock, and accepts orders that flow through the same inventory, refund, and
          accounting rules as your physical counter — ezPos is always the source of truth.
        </p>

        <nav aria-label="On this page" className="mt-5 flex flex-wrap gap-x-5 gap-y-3 text-sm font-semibold text-indigo-800">
          <a href="#library">PDF library</a><a href="#explorer">API explorer</a>
          <a href="#online-guide">Online guide</a><a href="/developers/webhooks">Webhooks</a>
        </nav>
        <Library />
        <h2 id="online-guide" className="mt-12 scroll-mt-24 text-2xl font-semibold">Storefront API</h2>
        <ApiExplorer />
        <StorefrontPlayground />
        <Section title="Run a sample store">
          <p>
            Create a sandbox key with <code>products:read</code>, <code>orders:read</code> and{" "}
            <code>orders:write</code>. Both examples request a current quote, place a fictional
            cash-on-delivery order and check its status. No payment is taken. Keep the secret on your
            server.
          </p>
          <div className="flex flex-wrap gap-3">
            <a
              className="rounded-lg bg-indigo-700 px-4 py-3 font-semibold text-white"
              href="/nextjs-storefront.zip"
              download
            >
              Next.js shop · ZIP
            </a>
            <a
              className="rounded-lg border border-indigo-300 px-4 py-3 font-semibold text-indigo-800"
              href="/php-storefront.zip"
              download
            >
              PHP and Laravel CLI · ZIP
            </a>
          </div>
          <p>
            Unzip your project and follow its README. Retry with the same reference to check that only
            one order is created.
          </p>
        </Section>
        <Section title="1. Get your API keys">
          <p>
            In your ezPos account, open <strong>Account → Integrations</strong> and select the business
            the website will serve. Choose <strong>Online only</strong> or
            <strong> Physical + online</strong>. Open <strong>I have a developer</strong>. The owner or a
            staff member with <code>storefront.manage</code> can issue keys on an eligible plan.
          </p>
          <p>
            Choose <strong>Create sandbox key</strong> for a first test. Select order access to try
            checkout. Each sandbox starts with ten notebooks at BDT 250 each. Use variant 1 and a
            fictional name only. Reset the key to clear sample orders and restore stock. Older keys
            labeled test can still affect real orders.
          </p>
          <p>
            When ready, create a separate live key. Select a new website and its branch for isolated
            orders, or choose the existing site when rotating its key. Shared keys use the default branch
            and share order access. A blank domain allows all origins. A hostname includes its
            subdomains. Only enable order management when your server authenticates buyers and checks
            that each order belongs to them.
          </p>
          <p>
            Store the secret on your server before dismissing it. To rotate, issue and verify a
            replacement before revoking the old key. Physical-only mode pauses access. When you return
            online, select <strong>Resume</strong> beside each key you still need.
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <code>ezpos_pk_…</code> — <strong>publishable</strong>: safe in browser code, catalog and
              availability reads only. Optionally domain-restricted.
            </li>
            <li>
              <code>ezpos_sk_…</code> — <strong>secret</strong>: server-to-server only (never in browser
              JavaScript). Required to create orders. Shown once at creation.
            </li>
          </ul>
        </Section>

        <Section title="2. Authentication">
          <p>
            Send the key as a Bearer token. All endpoints are scoped to the business that owns the key.
          </p>
          <Code>{`curl "$EZPOS_API_URL/api/v2/storefront/products" \\
  -H "Authorization: Bearer ezpos_pk_…"`}</Code>
          <p>
            The default limit is 600 requests per minute across both halves of a key pair. Back off on
            <code> 429</code>.
          </p>
        </Section>

        <Section title="Try a checkout in the sandbox">
          <p>
            Set <code>EZPOS_API_URL</code> to your backend origin, such as{" "}
            <code>http://localhost:3000</code> locally. Keep <code>EZPOS_SECRET_KEY</code> on the server.
            These examples use a sandbox key with both order scopes. Check for <code>sandbox: true</code>{" "}
            before placing the sample order.
          </p>
          <Code>{`// Run on your server with Node.js 20+ in a .mjs file
const api = process.env.EZPOS_API_URL + "/api/v2/storefront";
async function call(path, body, ref) {
  const res = await fetch(api + path, {
    method: body ? "POST" : "GET", redirect: "error",
    cache: "no-store", signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: "Bearer " + process.env.EZPOS_SECRET_KEY,
      "X-Ezpos-Environment": "sandbox",
      "Content-Type": "application/json",
      ...(ref ? { "Idempotency-Key": ref } : {})
    },
    body: JSON.stringify(body)
  });
  const json = await res.json();
  if (!res.ok || !json.sandbox) throw Error(json.message || "Use a sandbox key");
  return json.data;
}
const cart = {lines: [{variantId: 1, quantity: 2}],
  customer: {name: "Demo buyer"}, paymentMethod: "cod"};
const quote = await call("/quote", cart);
if (quote.total !== 500) throw Error("Review the total");
const order = await call("/orders", {...cart, reviewedTotal: quote.total, quoteToken: quote.quoteToken}, "demo-order-01");
console.log(await call("/orders/" + order.orderId));`}</Code>
          <p>
            Expect BDT 500, pending and unpaid. Repeating the same request keeps one order and eight
            units left. Change the buyer name with the same checkout reference to test a 409 conflict.
          </p>
          <a
            className="font-semibold text-indigo-700 underline"
            href="/storefront.openapi.json"
            download
          >
            Download the OpenAPI 3.1 reference for v1 and v2
          </a>
        </Section>

        <Section title="3. Products and availability">
          <Code>{`GET /api/v1/storefront/products?search=coffee&page=1
GET /api/v1/storefront/products/:productId
GET /api/v1/storefront/categories
GET /api/v1/storefront/brands
GET /api/v1/storefront/inventory?variantIds=12,13`}</Code>
          <p>
            Use <code>products:read</code> for the first four routes and <code>inventory:read</code> for
            stock. Replace v1 with v2 for new sites. The product list returns products, total, page and
            pageSize at the top level. Other successful responses wrap the result in data. Request up to
            50 products per page and 200 variant IDs per stock check. Use each variant’s availability
            after branch limits, reservations and stock buffers. A quote does not reserve stock.
          </p>
        </Section>

        <Section title="4. Creating orders">
          <p>
            Order submission requires the <strong>secret key</strong>, the
            <code> orders:write</code> scope, and an <code>Idempotency-Key</code> header with 8–120
            characters. Keep it for retries of the same cart. The server combines duplicate variants,
            with up to 200 lines and 999 units per variant. A changed request can return 409. Quote again
            after changes and use a fresh checkout reference.
          </p>
          <p>
            For v2, first send the cart to <code>POST /api/v2/storefront/quote</code>. Show the returned
            total, get buyer confirmation, then include the unchanged <code>quoteToken</code> and the
            amount as <code>reviewedTotal</code> in the order. Quotes expire after ten minutes. On a 409,
            check the error before retrying. For a changed price or expired quote, request a new quote
            and show it to the buyer. All prices are in BDT. Unsupported fields are rejected. The
            following v1 example remains available for existing sites.
          </p>
          <Code>{`POST /api/v1/storefront/orders
Authorization: Bearer ezpos_sk_…
Idempotency-Key: checkout-2026-10-31-000123

{
  "lines": [{ "variantId": 12, "quantity": 2 }],
  "customer": { "name": "Web buyer", "phone": "+8801700111222" },
  "paymentMethod": "cod",
  "externalOrderId": "your-order-42"
}`}</Code>
          <p>
            Response <code>201</code> with the order id, invoice number, and status (<code>pending</code>
            ). Insufficient online stock returns
            <code> 409</code> with the shortfall. A pending order holds stock for 30 minutes. Expiry can
            release stock while the order remains pending. Recheck stock before confirmation. Only record
            payment after verifying collection.
          </p>
        </Section>

        <Section title="Website checkout settings">
          <p>
            Choose a dedicated website when creating a live server key. The owner can open Connected
            stores, then Review catalog &amp; stock settings. Set a delivery fee, free delivery
            threshold, tax percentage and an optional timed discount. Send <code>couponCode</code> in
            both the quote and order. The server calculates tax and delivery from the discounted items in
            each shipment.
          </p>
          <p>
            Start with COD and test this on a separate test business. The sample sandbox supports the
            basic COD flow only. Keep customer details and payment links out of logs.
          </p>
        </Section>
        <Section title="Run the sandbox from your server">
          <p>
            Download the Node.js client above. Use Node 20 or newer. Set EZPOS_ORIGIN to the backend
            origin and EZPOS_KEY to a sandbox secret on your server. The client defaults to sandbox mode.
            Set environment to live only in an authorized merchant deployment.
          </p>
          <Code>{`import { storefront } from "./ezpos-storefront.mjs";
const shop = storefront({ origin: process.env.EZPOS_ORIGIN,
  secret: process.env.EZPOS_KEY });
const cart = { customer: { name: "Demo buyer" }, paymentMethod: "cod",
  lines: [{ variantId: 1, quantity: 2 }] };
const quote = await shop.quote(cart);
// Save cart, quote and reference in the buyer's server session.
// Run only after the buyer accepts the quoted total.
const order = await shop.place(cart, quote, "demo-order-01");
console.log(await shop.order(order.orderId));`}</Code>
          <p>
            In Postman, set backend and sandboxKey as private environment values. Run the collection in
            order. The quote step saves its token and amount. Change reference to start a new purchase.
            Keep it unchanged to try a retry. Requests include X-Ezpos-Environment so a live key will be
            rejected by this backend.
          </p>
        </Section>
        <Section title="Online payment with SSLCommerz">
          <p>
            In WooCommerce &amp; websites, open the site’s settings. The owner should check the business
            SSLCommerz account first. Use sandbox credentials on staging and verify the HTTPS callback.
            Set the return origin for each website. Add <code>payments:write</code> to a key with order
            access. Use this cart in the v2 quote and order flow above.
          </p>
          <Code>{`{
  "lines": [{"variantId": 12, "quantity": 2}],
  "paymentMethod": "sslcommerz",
  "customer": {"name": "Demo buyer", "email": "buyer@example.com",
               "phone": "01700000000", "address": "Demo road, Dhaka"}
}`}</Code>
          <p>
            Save the order ID and redirect the buyer to <code>data.payment.gatewayUrl</code> before it
            expires. Accept the return at <code>/orders/pay/return?sale=…</code>. Show payment pending
            until your server reads a paid, confirmed order via the order status API. The gateway sends
            its verification notification to the backend. A return page alone cannot prove payment. For
            an interrupted request retry with the same cart and key.
          </p>
        </Section>
        <Section title="Delivery rates and tracking">
          <p>
            Call <code>GET /api/v2/storefront/shipping-options</code> with order permission. When zones
            are configured, offer the listed areas only. Send the selected <code>shippingArea</code> and
            customer address in both quote and order requests. Otherwise omit the area and use the
            standard rate. Show the quoted delivery fee and estimated days for each shipment. After
            dispatch, read the courier and tracking number from the individual order.
          </p>
        </Section>
        <Section title="Delivery from multiple branches">
          <p>
            Enable extra branches in priority order. Send a COD or SSLCommerz cart with buyer name, phone
            and address to the split endpoints. Leave out locationId, externalOrderId and note. Show each
            shipment, delivery charge and the combined total for approval. Use one Idempotency-Key when
            submitting. Store the checkoutId and each shipment’s orderId for support.
          </p>
          <Code>{`POST /api/v2/storefront/split/quote
POST /api/v2/storefront/split/orders  + reviewedTotal and quoteToken
GET  /api/v2/storefront/split/orders/{checkoutId}`}</Code>
          <p>
            All shipments are reserved together. A stock or routing change requires a new quote. Fulfill,
            cancel or return each invoice separately. For SSLCommerz, include the buyer email and payment
            permission. Show that each shipment needs a separate payment before the buyer confirms. The
            initial submission only reserves the goods.
          </p>
          <p>
            When the buyer chooses a shipment, repeat the original split order request with the same
            reference and add <code>payShipmentOrderId</code> for that invoice. Redirect to{" "}
            <code>data.payment.gatewayUrl</code>. Check each invoice independently before shipping. An
            unpaid shipment may expire even if another was paid.
          </p>
        </Section>
        <Section title="After checkout">
          <Code>{`GET  /api/v2/storefront/orders/{id}          orders:read
POST /api/v2/storefront/orders/{id}/cancel   orders:manage
POST /api/v2/storefront/orders/{id}/returns  orders:manage

{ "reason": "Customer changed plans" }`}</Code>
          <p>
            Keep the order ID with your guest session or signed-in customer. Read status and tracking
            from your server. On live sites, only unpaid, unfulfilled pending orders can be cancelled.
            After completed delivery or pickup, a return request adds one timeline entry for staff. A 202
            response acknowledges the request. Staff still inspect goods and handle the refund. Sandbox
            orders stay pending until reset.
          </p>
        </Section>
        <Section title="Request an exchange">
          <p>
            Use a dedicated key with orders:manage after payment and delivery or pickup. Take the
            saleItemId from order status. Send complete invoice lines and active replacement variants
            with a unique Idempotency-Key. A 202 response means staff must inspect the goods and settle
            any difference. Follow <code>data.exchanges</code> in order status.
          </p>
          <Code>{`POST /api/v2/storefront/orders/{id}/exchanges
{
  "returns": [{"saleItemId": 42}],
  "replacements": [{"variantId": 18, "quantity": 1}],
  "reason": "damaged"
}`}</Code>
        </Section>
        <Section title="5. Next.js checkout example (legacy v1)">
          <p>
            A route handler that validates the cart against ezPos and creates the order server-side (full
            starter in the repository under <code>examples/nextjs-storefront/</code>):
          </p>
          <Code>{`// app/api/checkout/route.ts  (your server, not the browser)
export async function POST(request: Request) {
  const cart = await request.json();
  const res = await fetch(
    process.env.EZPOS_API_URL! + "/api/v1/storefront/orders",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: \`Bearer \${process.env.EZPOS_SECRET_KEY!}\`,
        "Idempotency-Key": cart.idempotencyKey, // from your checkout session
      },
      body: JSON.stringify({
        lines: cart.lines, // [{ variantId, quantity }]
        customer: cart.customer,
      }),
    },
  );
  if (res.status === 409) {
    const { message } = await res.json(); // stock changed — refresh cart
    return Response.json({ error: message }, { status: 409 });
  }
  const order = await res.json();
  return Response.json(order, { status: res.status });
}`}</Code>
          <p>
            PHP stores follow the same shape: a server-side
            <code> file_get_contents</code>/<code>curl</code> call with the secret key in the
            Authorization header.
          </p>
        </Section>

        <Section title="6. Webhooks">
          <p>Open <a className="underline" href="/developers/webhooks">the webhook developer guide</a> to select events, verify signed requests, simulate retries and download receiver examples. New endpoints require a signed test confirmation before activation.</p>
        </Section>

        <Section title="7. Errors">
          <Code>{`401 — missing/invalid/revoked API key
403 — scope missing, origin not allowed, or business mode not online-capable
409 — insufficient online stock for one or more lines
429 — rate limit exceeded (see the key’s minute limit in Integrations)`}</Code>
        </Section>
      </Container>
    </section>
  );
}
