import { receipt, sandbox, StoreError } from "../../sandbox";

function reply(data: object, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: Request) {
  // Next can normalize the internal URL to localhost. Compare the actual loopback host.
  const host = request.headers.get("host") || "";
  if (
    !/^(127\.0\.0\.1|localhost):\d+$/.test(host) ||
    request.headers.get("origin") !== "http://" + host ||
    request.headers.get("content-type") !== "application/json"
  )
    return reply({ error: "Open the shop in this browser." }, 403);
  const input = await request.json().catch(() => null);
  const invalid = () =>
    reply({ error: "Review your cart and try again." }, 400);
  if (!input || typeof input !== "object") return invalid();
  const {
    action,
    quantity,
    quoteToken,
    reviewedTotal,
    reference,
    orderId,
    proof,
  } = input;
  try {
    if (action === "track") {
      if (
        !Number.isSafeInteger(orderId) ||
        orderId < 1 ||
        proof !== receipt(orderId)
      )
        return invalid();
      const { data } = await sandbox("orders/" + orderId);
      return reply({
        status: data.status,
        paymentStatus: data.paymentStatus,
        total: data.total,
        invoiceNumber: data.invoiceNumber,
        orderId,
        proof,
      });
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10)
      return invalid();
    const cart = {
      lines: [{ variantId: 1, quantity }],
      customer: { name: "Demo buyer" },
      paymentMethod: "cod",
    };
    if (action === "quote") {
      const { data } = await sandbox("quote", cart);
      return reply({
        total: data.total,
        quoteToken: data.quoteToken,
        expires: data.quoteExpiresAt,
      });
    }
    if (
      action !== "buy" ||
      typeof reference !== "string" ||
      !/^[0-9a-f-]{36}$/.test(reference) ||
      typeof quoteToken !== "string" ||
      quoteToken.length > 100 ||
      !Number.isSafeInteger(reviewedTotal)
    )
      return invalid();
    const { data } = await sandbox(
      "orders",
      { ...cart, reviewedTotal, quoteToken },
      reference,
    );
    return reply({ ...data, proof: receipt(data.orderId) });
  } catch (e) {
    const status = e instanceof StoreError ? e.status : 502;
    const error =
      status === 409
        ? "Your quote or stock has changed. Refresh the shop and review again."
        : status === 429
          ? "Too many requests. Wait a minute and try again."
          : status === 404
            ? "This sample order is no longer available."
            : status === 401 || status === 403
              ? "Check the sandbox key and order permissions."
              : "Could not confirm the result. Retry here to keep the same order reference.";
    return reply({ error }, status);
  }
}
