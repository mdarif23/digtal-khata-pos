import fs from "node:fs";
import assert from "node:assert/strict";
const routes = fs.readFileSync(
  new URL("../src/modules/storefront/storefront.routes.ts", import.meta.url),
  "utf8",
);
const output = new URL("../../ezPosWebsite/public/storefront.openapi.json", import.meta.url);
const text = { type: "string" },
  id = { type: "integer", minimum: 1, maximum: 2147483647 };
const object = (properties, required = []) => ({ type: "object", properties, required });
const json = (schema) => ({ "application/json": { schema } });
const response = (description, schema) => ({ description, content: json(schema) });
const data = (properties) =>
  object({ success: { const: true }, data: object(properties) }, ["success", "data"]);
const money = { type: "number", minimum: 0 };
const sample = {
  lines: [{ variantId: 1, quantity: 2 }],
  customer: { name: "Demo buyer" },
  paymentMethod: "cod",
};
const routeSpecs = [
  ["products", "products:read", "Browse products"],
  ["products/{productId}", "products:read", "Read one product"],
  ["categories", "products:read", "List categories"],
  ["brands", "products:read", "List brands"],
  ["inventory", "inventory:read", "Check up to 200 variants"],
  ["orders", "orders:write", "Place a pending order", "post"],
  ["orders/{orderId}", "orders:read", "Read order status"],
  ["quote", "orders:write", "Calculate a total without reserving stock", "post"],
  ["orders/{orderId}/cancel", "orders:manage", "Cancel a pending unpaid order", "post"],
  ["orders/{orderId}/returns", "orders:manage", "Request a return for staff review", "post"],
  [
    "shipping-options",
    "orders:write",
    "List website delivery areas, rates, free thresholds and estimated days",
  ],
  ["split/quote", "orders:write", "Plan COD or prepaid shipments by branch", "post"],
  [
    "split/orders",
    "orders:write",
    "Reserve all reviewed shipments together or start one shipment payment",
    "post",
  ],
  ["split/orders/{checkoutId}", "orders:read", "Track each shipment by checkout ID"],
  ["orders/{orderId}/exchanges", "orders:manage", "Request an exchange for staff review", "post"],
];
const checkoutId = { ...text, format: "uuid" };
const items = { type: "array", items: { type: "object" } };
const shipments = {
  type: "array",
  items: object({
    orderId: id,
    locationId: id,
    status: text,
    fulfillmentStatus: text,
    paymentStatus: text,
    items,
    total: money,
    deliveryFee: money,
    expiresAt: { type: ["string", "null"] },
    amountDue: money,
    refundedTotal: { type: ["string", "number"] },
  }),
};
const exchange = {
  ...object(
    {
      reason: { enum: ["damaged", "wrong_item", "quality_issue", "customer_request", "other"] },
      returns: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: { ...object({ saleItemId: id }, ["saleItemId"]), additionalProperties: false },
      },
      replacements: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: {
          ...object({ variantId: id, quantity: { ...id, maximum: 999 } }, ["variantId", "quantity"]),
          additionalProperties: false,
        },
      },
    },
    ["reason", "returns", "replacements"],
  ),
  additionalProperties: false,
  example: {
    reason: "damaged",
    returns: [{ saleItemId: 42 }],
    replacements: [{ variantId: 8, quantity: 1 }],
  },
};
const paths = {};
for (const version of [1, 2])
  for (const [path, scope, summary, method = "get"] of routeSpecs.slice(
    0,
    version === 1 ? 7 : routeSpecs.length,
  )) {
    const url = "/api/v" + version + "/storefront/" + path;
    const pattern = url.replaceAll(/{(\w+)}/g, ":$1");
    const block = routes.split(/router\./).find((chunk) => chunk.includes('"' + pattern + '"'));
    assert.ok(
      block?.startsWith(method + "(") && block.includes('requireStorefrontScope("' + scope + '")'),
      "Route or permission drift at " + url,
    );
    const parameters = [];
    for (const [, name] of path.matchAll(/{(\w+)}/g))
      parameters.push({
        in: "path",
        name,
        required: true,
        schema: name === "checkoutId" ? checkoutId : id,
      });
    if (path === "products")
      for (const [name, schema] of Object.entries({
        search: text,
        categoryId: id,
        brandId: id,
        page: id,
        pageSize: { ...id, maximum: 50 },
        sort: { enum: ["newest", "price_asc", "price_desc", "name"] },
      }))
        parameters.push({ in: "query", name, schema });
    if (path === "inventory")
      parameters.push({
        in: "query",
        name: "variantIds",
        required: true,
        schema: { ...text, example: "1,2" },
      });
    const split = path.startsWith("split/");
    const create = path === "orders" || path === "split/orders";
    const requestExchange = path.endsWith("/exchanges");
    if (create || requestExchange)
      parameters.push({
        in: "header",
        name: "Idempotency-Key",
        required: true,
        schema: { ...text, minLength: 8, maxLength: 120 },
      });
    const success = create ? 201 : requestExchange || path.endsWith("/returns") ? 202 : 200;
    const result =
      path === "shipping-options"
        ? data({
            currency: text,
            zones: {
              type: "array",
              items: object({
                area: text,
                fee: money,
                freeFrom: { type: ["number", "null"] },
                days: id,
              }),
            },
            standard: { type: ["object", "null"] },
          })
        : requestExchange
          ? data({ requestId: checkoutId, status: text, duplicated: { type: "boolean" } })
          : split
            ? data(
                path === "split/quote"
                  ? {
                      shipments,
                      paymentPlan: { const: "per_shipment" },
                      total: money,
                      currency: text,
                      quoteToken: text,
                      quoteExpiresAt: text,
                      reserved: { const: false },
                    }
                  : {
                      checkoutId,
                      shipments,
                      paymentPlan: { const: "per_shipment" },
                      payment: object({ orderId: id, gatewayUrl: text, amount: money, expiresAt: text }),
                      total: money,
                      currency: text,
                      duplicated: { type: "boolean" },
                    },
              )
            : path === "products"
              ? object(
                  {
                    success: { const: true },
                    page: id,
                    pageSize: id,
                    total: { type: "integer" },
                    products: { type: "array", items: { type: "object" } },
                  },
                  ["success", "products"],
                )
              : ["brands", "categories"].includes(path)
                ? object(
                    { success: { const: true }, data: { type: "array", items: { type: "object" } } },
                    ["success", "data"],
                  )
                : data(
                    path === "orders"
                      ? {
                          orderId: id,
                          ...(version === 2
                            ? { payment: object({ gatewayUrl: text, amount: money, expiresAt: text }) }
                            : {}),
                          invoiceNumber: text,
                          paymentStatus: text,
                          status: text,
                          duplicated: { type: "boolean" },
                          total: money,
                          currency: text,
                          reservedUntil: { type: ["string", "null"] },
                        }
                      : path === "inventory"
                        ? {
                            availability: { type: "object", additionalProperties: { type: "number" } },
                            truncated: { type: "boolean" },
                          }
                        : path === "quote"
                          ? {
                              total: money,
                              currency: text,
                              reserved: { const: false },
                              quoteToken: text,
                              quoteExpiresAt: text,
                            }
                          : path === "orders/{orderId}"
                            ? {
                                id,
                                status: text,
                                fulfillmentStatus: text,
                                paymentStatus: text,
                                ...(version === 2
                                  ? {
                                      items,
                                      exchanges: items,
                                      payment: { type: ["object", "null"] },
                                      refund: { type: "object" },
                                    }
                                  : {}),
                              }
                            : {},
                  );
    const op = {
      summary,
      description:
        "Requires " +
        scope +
        (split || requestExchange
          ? ". Dedicated website only"
          : version === 2 && scope === "orders:write"
            ? ". SSLCommerz also requires payments:write, a dedicated website with return origin, buyer phone and email"
            : "") +
        ". " +
        (scope.startsWith("orders")
          ? "Use a server secret. Authenticate the shopper in your app before accessing an order."
          : "Use a scoped publishable or server key."),
      "x-scope": scope,
      parameters,
      responses: {
        [success]: response(summary, result),
        default: response(
          "400 invalid input, 401 key, 403 permission, 404 unavailable, 409 conflict, 429 rate limit or 503 paused",
          object({ success: { const: false }, message: text, quote: { type: "object" } }),
        ),
      },
    };
    if (method === "post") {
      const strict = version === 2,
        review = strict && create;
      const schema = requestExchange
        ? exchange
        : scope === "orders:manage"
          ? {
              ...object({ reason: { ...text, minLength: 3, maxLength: 300 } }, ["reason"]),
              additionalProperties: false,
              example: { reason: "Customer request" },
            }
          : {
              ...object(
                {
                  lines: {
                    type: "array",
                    minItems: 1,
                    maxItems: 200,
                    items: {
                      ...object({ variantId: id, quantity: { ...id, maximum: 999 } }, [
                        "variantId",
                        "quantity",
                      ]),
                      additionalProperties: !strict,
                    },
                  },
                  customer: {
                    ...object(
                      {
                        name: { ...text, minLength: 1, maxLength: split ? 150 : 255 },
                        phone: { ...text, ...(split ? { minLength: 3 } : {}), maxLength: 20 },
                        address: { ...text, ...(split ? { minLength: 3 } : {}), maxLength: 500 },
                        email: { ...text, maxLength: 255 },
                      },
                      split ? ["name", "phone", "address"] : ["name"],
                    ),
                    additionalProperties: !strict,
                  },
                  paymentMethod: split
                    ? {
                        enum: ["cod", "sslcommerz"],
                        description:
                          "Prepaid shipments require payments:write and a buyer email. Each invoice has its own payment.",
                      }
                    : strict
                      ? { enum: ["cod", "sslcommerz"] }
                      : text,
                  ...(strict
                    ? {
                        shippingArea: { ...text, maxLength: 100 },
                        couponCode: { ...text, pattern: "^[a-zA-Z0-9_-]{3,32}$" },
                      }
                    : {}),
                  ...(split
                    ? {}
                    : {
                        locationId: id,
                        externalOrderId: { ...text, maxLength: 100 },
                        note: { ...text, maxLength: 1000 },
                      }),
                  ...(split && create
                    ? {
                        payShipmentOrderId: {
                          ...id,
                          description:
                            "Only on replay of the original reservation with the same reference. Choose one unpaid shipment.",
                        },
                      }
                    : {}),
                  reviewedTotal: money,
                  ...(review
                    ? {
                        quoteToken: {
                          ...text,
                          description:
                            "Pass the unmodified quoteToken from the matching quote endpoint within ten minutes.",
                        },
                      }
                    : {}),
                },
                [
                  "customer",
                  "lines",
                  ...(split ? ["paymentMethod"] : []),
                  ...(review ? ["reviewedTotal", "quoteToken"] : []),
                ],
              ),
              additionalProperties: !strict,
              example: {
                ...sample,
                ...(split
                  ? {
                      customer: {
                        name: "Demo buyer",
                        phone: "01700000000",
                        address: "Demo road, Dhaka",
                      },
                    }
                  : {}),
                ...(review ? { reviewedTotal: 500, quoteToken: "REPLACE_WITH_QUOTE_TOKEN" } : {}),
              },
            };
      op.requestBody = { required: true, content: json(schema) };
    }
    paths[url] = { [method]: op };
  }
assert.equal(new Set(routes.match(/"\/api\/v[12]\/storefront\/[^"]+/g)).size, Object.keys(paths).length);
const spec = {
  openapi: "3.1.0",
  info: {
    title: "ezPos Storefront API",
    version: "2.0.0",
    description:
      "Set the server to your ezPos backend. V1 supports existing clients. V2 supports reviewed checkout in BDT, single-branch and per-shipment online payments, split COD orders and exchange requests. Sandbox keys use sample variant 1 and fictional names only.",
  },
  security: [{ bearer: [] }],
  components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
  paths,
};
const content = JSON.stringify(spec, null, 2) + "\n";
if (process.argv.includes("--write")) fs.writeFileSync(output, content);
else if (fs.existsSync(output))
  assert.equal(
    fs.readFileSync(output, "utf8").replaceAll("\r\n", "\n"),
    content,
    "Regenerate the storefront reference with --write",
  );
console.log("Checked", Object.keys(paths).length, "versioned storefront routes and scopes.");
