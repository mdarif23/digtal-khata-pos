import { getTenant } from "@/lib/tenant";
import { CartView } from "@/components/cart-view";

// Server-rendered per tenant — excluded from prerender.
export const dynamic = "force-dynamic";

export default async function CartPage() {
  const tenant = await getTenant();
  return tenant ? <CartView storefrontId={tenant.config.storefront.id} /> : null;
}
