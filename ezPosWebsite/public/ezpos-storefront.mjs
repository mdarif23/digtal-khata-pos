// ezPos v2 • server-side JavaScript, Node 20+. Keep secrets on your server.
export function storefront({ origin, secret, environment = "sandbox" }) {
  if (typeof window !== "undefined")
    throw new Error("Use the server-side client on your merchant server.");
  const url = new URL(origin);
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("Use the HTTPS backend origin or local development server.");
  if (!secret || !["sandbox", "live"].includes(environment))
    throw new Error("Set the server key and environment.");
  const id = (n) => {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid identifier.");
    return n;
  };
  async function send(path, body, reference) {
    const res = await fetch(url.origin + "/api/v2/storefront/" + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: "Bearer " + secret,
        "Content-Type": "application/json",
        "X-Ezpos-Environment": environment,
        ...(reference ? { "Idempotency-Key": reference } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const reply = await res.json().catch(() => null);
    if (!res.ok || !reply?.success)
      throw Object.assign(new Error(reply?.message || "Storefront request failed"), {
        status: res.status,
        retryAfter: res.headers.get("Retry-After"),
      });
    return reply.data ?? reply;
  }
  function reserve(path, cart, quote, reference, payShipmentOrderId) {
    if (
      !quote?.quoteToken ||
      !Number.isFinite(quote.total) ||
      typeof reference !== "string" ||
      reference.trim().length < 8 ||
      reference.length > 120
    )
      throw new Error("Supply the reviewed quote and original checkout reference.");
    return send(
      path,
      { ...cart, reviewedTotal: quote.total, quoteToken: quote.quoteToken, payShipmentOrderId },
      reference,
    );
  }
  return Object.freeze({
    products: (page = 1) => send("products?page=" + id(page)),
    inventory: (ids) => send("inventory?variantIds=" + ids.map(id).join(",")),
    shipping: () => send("shipping-options"),
    quote: (cart) => send("quote", cart),
    place: (cart, quote, reference) => reserve("orders", cart, quote, reference),
    order: (n) => send("orders/" + id(n)),
    splitQuote: (cart) => send("split/quote", cart),
    split: (cart, quote, reference) => reserve("split/orders", cart, quote, reference),
    payShipment: (cart, quote, reference, n) => reserve("split/orders", cart, quote, reference, id(n)),
    shipments: (checkout) => send("split/orders/" + encodeURIComponent(checkout)),
  });
}
