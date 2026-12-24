import { serverConfig, requireInternalToken } from "@/lib/config";
import { fetchProduct } from "@/lib/backend";
export async function POST(req: Request) {
  const storefrontId = Number(req.headers.get("x-storefront-id"));
  const input = await req.json().catch(() => null);
  if (!storefrontId || req.headers.has("x-storefront-preview") || !input)
    return Response.json({ message: "Unavailable" }, { status: 400 });
  const r = await fetch(serverConfig.backendUrl + "/api/internal/storefront/member", {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-internal-token": requireInternalToken() },
    body: JSON.stringify({ ...input, storefrontId, token: req.headers.get("authorization")?.slice(7) }),
  });
  const body = await r.json();
  if (r.ok && input.action === "reorder") {
    const lines = body.data.lines as { variantId: number; productId: number; quantity: number }[];
    if (lines.length > 50)
      return Response.json({ message: "Please add these items individually." }, { status: 400 });
    const items = await Promise.all(
      lines.map(async (line) => {
        const p = await fetchProduct(storefrontId, line.productId);
        const v = p?.variants.find((v) => v.id === line.variantId);
        if (!p || !v || v.availability < line.quantity || line.quantity > 99) return null;
        return {
          ...line,
          name: p.name,
          price: v.price,
          serial: p.serial,
          variantLabel: v.options ?? v.sku,
          image: p.images[0] ?? null,
        };
      }),
    );
    if (items.some((i) => !i))
      return Response.json(
        { message: "Some items are unavailable. Please choose alternatives." },
        { status: 409 },
      );
    return Response.json({ data: { items } });
  }
  return Response.json(body, { status: r.status });
}
