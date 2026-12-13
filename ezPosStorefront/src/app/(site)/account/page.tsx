import { getTenant } from "@/lib/tenant";

import { ShopperAccount } from "@/components/shopper-account";

export const dynamic = "force-dynamic";

export default async function AccountPage() {
  const tenant = await getTenant();
  if (!tenant) return null;
  const storefront = tenant.config.storefront;
  return (
      <ShopperAccount enabled={storefront.flags.shopperAccountsEnabled === true} />

  );
}
