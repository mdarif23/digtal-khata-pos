import { getTenant } from "@/lib/tenant";
import { fetchCatalog } from "@/lib/backend";
const xml = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
export async function GET() {
  const t = await getTenant();
  if (!t || t.config.source !== "published" || !t.config.growth?.feed)
    return new Response(null, { status: 404 });
  const shop = t.config.storefront;
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><title>' +
      xml(shop.name) +
      "</title><link>" +
      xml(t.origin) +
      "</link><description>" +
      xml(shop.name) +
      "</description>",
  ];
  const seen = new Set<number>();
  let expected: number | undefined;
  for (let page = 1; ; page++) {
    const batch = await fetchCatalog({ storefrontId: shop.id, feed: true, page });
    if (!batch || batch.page !== page || !batch.pageSize || page > 500)
      return new Response(null, { status: 503 });
    expected ??= batch.total;
    if (expected !== batch.total || expected > 500 * batch.pageSize)
      return new Response(null, { status: 503 });
    for (const p of batch.products) seen.add(p.id);
    for (const p of batch.products)
      for (const v of p.variants) {
        if (v.availability <= 0 || v.unavailableReason || !(v.price > 0)) continue;
        const image = v.gallery?.[0]?.url || p.gallery?.[0]?.url || p.images?.[0];
        if (!image || !/^https?:\/\//i.test(image)) continue;
        out.push(
          "<item><g:id>" +
            v.id +
            "</g:id><g:item_group_id>" +
            p.id +
            "</g:item_group_id><title>" +
            xml(v.name || p.name) +
            "</title><description>" +
            xml(p.description || p.name) +
            "</description><link>" +
            xml(t.origin) +
            "/products/" +
            p.id +
            "?variant=" +
            v.id +
            "</link><g:image_link>" +
            xml(image) +
            "</g:image_link><g:availability>in stock</g:availability><g:price>" +
            Number(v.price).toFixed(2) +
            " BDT</g:price></item>",
        );
      }
    if (page * batch.pageSize >= batch.total) break;
  }
  if (seen.size !== expected) return new Response(null, { status: 503 });
  return new Response(out.join("") + "</channel></rss>", {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}
