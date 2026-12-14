export function posUrl(businessId: number) {
  const url = new URL(process.env.NEXT_PUBLIC_POS_URL ?? "http://localhost:5173");
  url.searchParams.set("business", String(businessId));
  return url.href;
}
