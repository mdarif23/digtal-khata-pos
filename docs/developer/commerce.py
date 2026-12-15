from chapters import topic, code, note, link, section, steps, flow
from reference import operations
from model import HERE


def api():
    def page(*args, **kwargs):
        return topic('api-reference', *args, **kwargs)

    yield page('Connect your server','Start new projects with v2. The online explorer builds a preview without calling the API. The server examples make requests.',
        flow('Customer','Your server','ezPos API','Order record'),
        section('Set the base URL','Set EZPOS_API_URL to the backend origin without a trailing slash. Use HTTPS for hosted services. Keep the sample secret in EZPOS_SECRET_KEY on your server. Use the credentials for the business and site you intend to serve.'),
        code(r'''curl --fail-with-body "$EZPOS_API_URL/api/v2/storefront/products" \
  -H "Authorization: Bearer $EZPOS_SECRET_KEY" \
  -H "X-Ezpos-Environment: sandbox"'''),
        section('Read the result','Look for success and sandbox set to true. Find products at the top level. Most other responses place the result in data. Example responses below show selected fields. Substitute the IDs from your own responses.'),
        section('Choose the right environment','For real checkout, use a dedicated website and a live server key in an authorized environment. X-Ezpos-Environment takes sandbox or live and rejects a mismatch. For workflows outside the sample catalog use a separate test business.'),
        note('For existing v1 clients','Migrate reads first. Add a quote and buyer review before switching order creation. Keep one submission path per cart during migration. Compare the two versions using separate demo references.'),
        link('Download the OpenAPI specification','/storefront.openapi.json'), terms='authentication bearer headers v1 v2 secret')
    yield page('Choose permissions','Match the key to the operations your site performs. Billing access and business mode can restrict a key even when it has the right scopes.',
        section('Catalog and inventory','products:read covers products, brands and categories. inventory:read covers variant quantities. A publishable key is limited to read operations for the public catalog. Restrict browser origins in the key form.'),
        section('Checkout and delivery','Use a server secret for order operations. orders:write covers quotes and submissions. orders:read covers order lookup. Check the operation page for each required scope, including shipping options.'),
        section('After checkout','Grant orders:manage only if the application offers cancellation, return or exchange requests. An exchange needs a dedicated website key. Before accessing an order, check that the signed-in shopper or guest session owns it.'),
        section('Online payment','Add payments:write for SSLCommerz in addition to the order permissions. Configure the merchant account and site return origin before testing.'),
        note('Replace a key','Create a replacement for the same website, update the server, confirm a read and a controlled checkout, then revoke the old key. Review expiry dates regularly.'),
        link('Manage website access','/account/integrations'),terms='403 inventory:read permissions scopes payment')
    yield page('Run a sandbox checkout','Use Node.js 20 or newer. Save the helper and this example in the same directory. The helper uses EZPOS_ORIGIN and EZPOS_KEY in this example.',
        code((HERE/'checkout.mjs').read_text(encoding='utf-8')),
        section('Verify the result','On a fresh sandbox key, expect an order ID and unpaid. Use the same reference to repeat that purchase. Change the reference only for an independent checkout. Reset sample inventory before repeating a ten-unit test.'),
        note('Moving to a real store','Persist the cart, quote and unique reference with the buyer session. Ask for confirmation before placing the order. Never automatically accept a changed total.'),
        link('Download the Node.js helper','/ezpos-storefront.mjs'),
        link('Download the sandbox Postman collection','/ezpos-sandbox.postman_collection.json'),terms='sample javascript node postman')
    yield page('Add a website route','Read the catalog on the server. These short examples use the sandbox marker to prevent an accidental live request. Download the starters for a working checkout.',
        section('Next.js App Router','Place this code in a server route such as app/api/catalog/route.ts. Keep the secret out of browser-facing variables.'),
        code('''import { storefront } from "./ezpos-storefront.mjs";
export async function GET() {
  const shop = storefront({
    origin: process.env.EZPOS_ORIGIN,
    secret: process.env.EZPOS_KEY
  });
  const result = await shop.products();
  return Response.json(result.products);
}'''),
        section('Laravel','Set services.ezpos.url and services.ezpos.secret in server configuration. Read the list from a controller action.'),
        code(r'''return \Illuminate\Support\Facades\Http::withToken(
    config('services.ezpos.secret')
)->withHeaders(['X-Ezpos-Environment' => 'sandbox'])
 ->withoutRedirecting()->timeout(15)
 ->get(config('services.ezpos.url').'/api/v2/storefront/products')
 ->throw()->json('products');'''),
        link('Download the Next.js starter','/nextjs-storefront.zip'),link('Download the PHP starter','/php-storefront.zip'),
        terms='Next.js Laravel PHP')
    yield page('Read availability in PHP','Use the variant, not the parent item. A shirt can be available in one color and sold out in another.',
        code('''<?php
$url = getenv('EZPOS_API_URL').'/api/v2/storefront/inventory?variantIds=1';
$ch = curl_init($url);
curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT => 15,
    CURLOPT_HTTPHEADER => [
        'Authorization: Bearer '.getenv('EZPOS_SECRET_KEY'),
        'X-Ezpos-Environment: sandbox',
    ],
]);
$body = curl_exec($ch);
if ($body === false || curl_getinfo($ch, CURLINFO_HTTP_CODE) !== 200) {
    throw new RuntimeException('Inventory unavailable');
}
$result = json_decode($body, true, 512, JSON_THROW_ON_ERROR);
if (empty($result['sandbox'])) throw new RuntimeException('Wrong store');
$available = $result['data']['availability']['1'] ?? null;'''),
        section('Before checkout','An assigned branch has ten units. A counter sale takes one and the site holds one back as a buffer. Offer eight if there are no other commitments. Read the API value even if a cached product page still shows ten.'),
        note('When two buyers want the last unit','A quote does not reserve stock. If the other buyer finishes first, show the shortfall and offer a smaller quantity or another variant. Request a fresh quote.'),
        link('Browse working examples','/developers#explorer'), terms='PHP inventory variants stock buffer')
    yield page('Build the checkout body','Send JSON. These constraints apply to real store requests. The sample key accepts a smaller set of fields.',
        section('Required cart fields','lines contains 1 to 200 items. Each line needs a positive integer variantId and quantity from 1 to 999. Keep the combined quantity per variant within 999. Send a customer object with name (1 to 255 characters for single orders).'),
        section('Customer details','phone is a string up to 20 characters. address accepts up to 500 and email up to 255. Collect the delivery and payment details required by your merchant. For split orders use name up to 150, phone at least 3 and address at least 3.'),
        section('Optional single-order fields','locationId is a positive integer. externalOrderId accepts up to 100 characters and note up to 1,000. Omit all three for split orders. Choose paymentMethod cod or sslcommerz in v2. Split requests require the method.'),
        section('Confirm the quote','Include shippingArea (1 to 100 characters) and couponCode (3 to 32 letters, digits, underscores or hyphens) where applicable. Keep all cart fields the same on submission. Add the returned quoteToken and numeric reviewedTotal in BDT.'),
        note('Sample key limits','Use variant 1, a fictional customer name, COD and a maximum of ten available units. Omit other customer and shipping fields. The sample ledger cannot fulfill an order.'),
        terms='lines quantity shippingArea couponCode quoteToken reviewedTotal')
    yield page('Take payment with SSLCommerz','Use a dedicated website in a separate test business. The ezPos sample key cannot run gateway payments.',
        flow('Quote','Reserve','Gateway','Check order'),
        steps('Have the owner verify the merchant account, configure the website return origin and test the HTTPS callback using provider sandbox credentials.',
              'Include buyer phone and email and request the quote with order and payment scopes. Submit the reviewed order with the original cart and a stable reference.'),
        code('''{
  "lines": [{"variantId": 12, "quantity": 2}],
  "paymentMethod": "sslcommerz",
  "customer": {"name": "Demo buyer", "email": "buyer@example.com",
    "phone": "01700000000", "address": "Demo road, Dhaka"}
}'''),
        section('After submission','Save data.orderId and redirect to data.payment.gatewayUrl before expiry. Accept the buyer at /orders/pay/return?sale=... and read the order from your server. The provider sends its verification independently.'),
        note('Delayed verification','Show a pending state until the order shows confirmed payment. A browser return cannot prove settlement. Reconcile unclear transactions against the provider before collecting again.'),
        terms='SSLCommerz callback payment.succeeded gatewayUrl pending')
    yield page('Ship from several branches','Enable additional branches in priority order. A split checkout groups separate invoices under a single checkout ID.',
        section('Calculate delivery','Read shipping-options. If zones exist, send the selected area in shippingArea. Verify fees, tax, discounts and any free-delivery threshold against the quote. Show each shipment charge and combined total before confirmation.'),
        steps('Use split/quote with the buyer details and payment method. Show the proposed shipments. If routes or quantities change, quote again.',
              'Submit split/orders with the approved amount, token and one Idempotency-Key. The initial submission reserves the items together. Save checkoutId and each orderId.',
              'For prepaid orders let the buyer choose an invoice. Replay the original reservation using the same reference and add payShipmentOrderId. Redirect to the returned gatewayUrl for that shipment.',
              'Read split/orders/{checkoutId}. Confirm each payment independently and process fulfillment, cancellation or return per invoice.'),
        note('Example','A Dhaka branch ships two shirts and another branch ships shoes. If the second invoice expires unpaid, check that invoice separately. Never mark it paid because the shirts were paid for.'),
        terms='split checkout payShipmentOrderId branch delivery shipping')
    yield page('After delivery','Use the latest order state when presenting available actions. Keep order history accessible to the correct shopper.',
        section('Track or cancel','Read order status for fulfillment and available tracking details. Cancel only unpaid, unfulfilled pending orders. A pending status can outlast a reservation. Recheck availability before confirmation.'),
        section('Request a return','After delivery or pickup, send a reason between 3 and 300 characters. A 202 response acknowledges a request. Staff inspect the returned item and settle any refund. Check the original payment before making a payout.'),
        section('Request an exchange','For a paid and delivered or collected order, send 1 to 50 complete invoice lines in returns and 1 to 50 replacements. Each return needs saleItemId. Each replacement needs variantId and quantity from 1 to 999. Use a unique reference.'),
        code('''// Exchange reason values
damaged | wrong_item | quality_issue | customer_request | other'''),
        note('Damaged goods','Record the requestId and follow data.exchanges. Staff can reject or complete a request and settle differences. Keep damaged units out of sellable inventory until inspected.'),
        terms='refund exchange order status returns tracking')
    yield page('Handle errors and retries','Read the HTTP status and the returned message. Keep a stable reference for the same purchase across interruptions.',
        code('''# Typical error envelope, wording depends on the operation
{"success": false, "message": "Product not found."}'''),
        section('400 or 404 / input and availability','Check the field types, required IDs, version and site. Reload the catalog before offering an unavailable variant. Never switch stores automatically to find a record.'),
        section('401 or 403 / access','Verify the configured key, environment, expiry, scope, business mode, site assignment and browser origin. Pause calls until access is corrected.'),
        section('409 / conflicting state','Read the reason. Requote a changed cart or expired token and get buyer approval. For a stock conflict adjust quantities. For an uncertain write, look up the original operation before resubmitting.'),
        section('429 or 503 / temporary failure','Respect Retry-After when provided. Reduce concurrency, wait longer between retries and limit attempts. If ordering is paused, show an unavailable message and notify the store.'),
        note('Duplicate prevention','Use a unique 8 to 120 character Idempotency-Key on order creation, split creation and exchanges. Store it before sending. Never reuse an old key for another cart.'),
        terms='400 401 403 404 409 429 503 errors idempotency')
    yield page('Read the response fields','Check success before reading payloads. The examples show selected fields. Use the current OpenAPI file alongside a real response from the selected environment.',
        section('Products','The list has products (array), page, pageSize and total (integers) at the top level. Product details are in data. Persist the product ID for the catalog page and the variant ID for each line. Categories and brands return arrays in data.'),
        section('Stock and shipping','data.availability maps variant IDs to quantities. Check the boolean truncated when requesting a batch. Shipping data contains currency and zones. A zone has area, fee, freeFrom and days. standard may be null when zones exist.'),
        section('Quote','Read data.total as a BDT amount. Keep data.quoteToken and quoteExpiresAt server-side. The reserved flag is false. Never construct a proof from a displayed amount. Request a new quote after an edit.'),
        section('Single order submission','Store orderId, invoiceNumber, status, paymentStatus, total, currency and duplicated. A live order can include reservedUntil and payment. The latter can include gatewayUrl, amount and expiresAt. Keep payment links out of logs.'),
        note('V1 migration','Use v2 for prepaid orders, coupons, shipping areas and reviewed delivery or tax. A v1 request can conflict when the store requires reviewed pricing.'),
        link('Get the machine-readable schema','/storefront.openapi.json'),
        terms='response fields paymentStatus quoteExpiresAt availability')
    yield page('Interpret order status','Show fulfillment, payment and customer service as separate states. Fields can be absent in a sample or legacy response.',
        section('Order progress','Use data.id to correlate a read. Look at status, fulfillmentStatus, paymentStatus and total. In v2, tracking may be null. Otherwise inspect courier, number and expectedDelivery. Use the current order to confirm a change after a webhook.'),
        section('After-sales fields','V2 includes items and exchanges. A request can include requestId, status, createdAt, reviewedAt and replacementSaleId. A true returnRequested flag means a request exists. Compare payment and refund details with the original invoice.'),
        section('Split shipments','Keep the checkoutId string separate from the numeric orderId for each shipment. Read shipments as an array. Compare locationId, status, fulfillmentStatus, paymentStatus, items, deliveryFee, total, amountDue, refundedTotal and expiresAt where available.'),
        section('Timeline example','A buyer pays for shipment A. Shipment B remains unpaid. Show A as paid and keep its fulfillment status separate. If B expires, refresh the combined view and contact the buyer before preparing a new order.'),
        note('If an expected field is missing','Preserve the order reference, reload the current status and check version and environment. An absent field is not proof of a zero balance or successful refund.'),
        terms='tracking paymentStatus fulfillmentStatus exchange refund orderId')
    yield from operations()
