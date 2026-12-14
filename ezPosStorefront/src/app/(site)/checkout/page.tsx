import {Localized} from "@/components/experience";
import { getTenant } from "@/lib/tenant";
import { CheckoutForm } from "@/components/checkout-form";


// Server-rendered per tenant — excluded from prerender.
export const dynamic = "force-dynamic";

export default async function CheckoutPage() {
  const tenant = await getTenant();
  if (!tenant) return null;
  if (tenant.config.source === "preview") return <p>Orders are disabled in preview.</p>;
  return (
    <div className="mx-auto px-4 py-8" style={{ maxWidth: "48rem" }}>
      <h1 className="text-2xl font-bold"><Localized en="Checkout" bangla="চেকআউট"/></h1>
      <CheckoutForm pages={tenant.config.pages} phone={tenant.config.storefront.contact?.phone}
        refundDeliveryOnFullReturn={tenant.config.storefront.flags.refundDeliveryOnFullReturn === true}
        storefrontId={tenant.config.storefront.id}
        returnOrigin={tenant.origin}
        pickupBranches={tenant.config.pickupBranches}
        zones={tenant.config.zones}
        storePickupEnabled={tenant.config.storefront.flags.storePickupEnabled}
        pickupLocation={tenant.config.pickupLocation ?? null}
        gatewayUnavailable={!!tenant.config.gatewayUnavailable}
        paymentMethods={tenant.config.paymentMethods ?? []}
      />
    </div>
  );
}
