import {Experience} from "@/components/experience";
import {headers} from "next/headers";
import type { Metadata } from "next";
import { getTenant } from "@/lib/tenant";
import { tokensToStyle } from "@/lib/theme";
import { CartProvider } from "@/components/cart-context";
import { ShopperProvider } from "@/components/shopper-context";
import { Header } from "@/components/header";
import { Footer } from "@/components/footer";
import { AnalyticsBeacon, TrackingProvider } from "@/components/analytics-beacon";

/**
 * Tenant shell: injects the storefront's design tokens, wraps every page in
 * header/footer + cart context, and generates per-tenant SEO metadata.
 * Unknown hosts never reach this layout (the proxy rewrites to /parked).
 */
export async function generateMetadata(): Promise<Metadata> {
  const tenant = await getTenant();
  if (!tenant) return { title: "Store", robots: { index: false, follow: false } };
  const seo = tenant.config.storefront.seo;
  const tokens=(tenant.config.storefront.config.tokens??{}) as Record<string,string>;
  const pathname=(await headers()).get("x-storefront-path")||"/";
  const indexing = tenant.config.storefront.flags.searchIndexingEnabled;
  return {
    metadataBase:new URL(tenant.origin),alternates:{canonical:tenant.origin+pathname},...(tokens.faviconUrl?{icons:{icon:tokens.faviconUrl}}:{}),
    title: {
      default: seo?.title || tenant.config.storefront.name,
      template: `%s · ${seo?.title || tenant.config.storefront.name}`,
    },
    description: seo?.description || `Shop online at ${tenant.config.storefront.name}.`,
    openGraph: {
      title: seo?.title || tenant.config.storefront.name,
      description: seo?.description || `Shop online at ${tenant.config.storefront.name}.`,
      type: "website",...(tokens.socialImage?{images:[tokens.socialImage]}:{}),
      siteName: tenant.config.storefront.name,
    },
    robots: indexing && tenant.config.source === "published"
      ? { index: true, follow: true }
      : { index: false, follow: false },
  };
}

export default async function SiteLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const tenant = await getTenant();
  if (!tenant) {
    // Defensive: the proxy parks unknown hosts; an offline-but-resolved
    // tenant still shows the store name with an offline notice.
    return (
      <main className="flex min-h-screen items-center justify-center p-6 text-center">
        <p className="text-sm text-slate-500">This store is not available right now.</p>
      </main>
    );
  }

  const tokens = (tenant.config.storefront.config.tokens ?? {}) as Record<string, string>;

  return (
    <TrackingProvider value={tenant.config.source === "published" && tenant.config.storefront.flags.analyticsEnabled ? tenant.config.storefront.id : null}>
    <CartProvider storefrontId={tenant.config.storefront.id}>
      <ShopperProvider active={tenant.config.source==="published"&&tenant.config.storefront.flags.shopperAccountsEnabled} storefrontId={tenant.config.storefront.id}>
      <Experience store={tenant.config.storefront.id} settings={tenant.config.growth} live={tenant.config.source==="published"} tracking={tenant.config.storefront.flags.analyticsEnabled}>
      <div style={tokensToStyle(tokens)} className="flex min-h-screen flex-col bg-[var(--sf-bg)] text-[var(--sf-text)]">
        {tenant.config.source === "preview" ? (
          <div className="bg-amber-400 px-4 py-1.5 text-center text-xs font-semibold text-amber-950">
            Preview · Checkout disabled · <a href="/?exitPreview=1" className="underline">Exit preview</a>
          </div>
        ) : null}
        <Header tenant={tenant.config} />
        <main className="flex-1">{children}</main>
        <Footer tenant={tenant.config} />
        {tenant.config.storefront.flags.analyticsEnabled &&
        tenant.config.source === "published" ? (
          <AnalyticsBeacon storefrontId={tenant.config.storefront.id} />
        ) : null}
      </div>
      </Experience>
      </ShopperProvider>
    </CartProvider>
    </TrackingProvider>
  );
}
