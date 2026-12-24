import {ProductActions} from "@/components/experience";
import {preferredVariant} from "@/lib/purchase-options";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTenant } from "@/lib/tenant";
import { fetchProduct } from "@/lib/backend";
import { AddToCart } from "@/components/add-to-cart";
import { AnalyticsBeacon } from "@/components/analytics-beacon";


export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const tenant = await getTenant();
  if (!tenant) return {};
  const product = await fetchProduct(tenant.config.storefront.id, Number(id));
  if (!product) return { title: "Product not found" };
  const variant = preferredVariant(product);
  return {
    alternates:{canonical:tenant.origin+"/products/"+product.id},
    title: product.seoTitle||product.name,
    description:
      product.seoDescription||product.description?.slice(0, 160) ||
      `Buy ${product.name} online from ${tenant.config.storefront.name}.`,
    openGraph: {
      title: product.seoTitle||product.name,
      description: product.seoDescription||product.description?.slice(0, 160) || undefined,
      images: product.images[0] ? [product.images[0]] : undefined,
      type: "website",
    },
    other: variant
      ? { "product:price:amount": String(variant.price), "product:price:currency": "BDT" }
      : undefined,
  };
}

// Server-rendered per tenant — excluded from prerender.
export const dynamic = "force-dynamic";

export default async function ProductPage({
  params,searchParams,
}: {searchParams:Promise<{variant?:string}>;
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const tenant = await getTenant();
  if (!tenant) return null;
  const productId = Number(id);
  if (!Number.isInteger(productId) || productId <= 0) notFound();

  const product = await fetchProduct(tenant.config.storefront.id, productId);
  if (!product) notFound();

  const defaultVariant = preferredVariant(product);
  const indexing = tenant.config.storefront.flags.searchIndexingEnabled;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.name,
    description: product.description ?? undefined,
    image: product.images.length > 0 ? product.images : undefined,
    brand: product.brandName ? { "@type": "Brand", name: product.brandName } : undefined,
    category: product.categoryName ?? undefined,
    offers: defaultVariant
      ? {
          "@type": "Offer",
          price: defaultVariant.price,
          priceCurrency: "BDT",
          availability:
            defaultVariant.availability > 0
              ? "https://schema.org/InStock"
              : "https://schema.org/OutOfStock",
        }
      : undefined,
  };

  return (
    <div className="mx-auto px-4 py-8" style={{ maxWidth: "var(--sf-container)" }}>
      {tenant.config.storefront.flags.analyticsEnabled &&
      tenant.config.source === "published" ? (
        <AnalyticsBeacon storefrontId={tenant.config.storefront.id} productId={product.id} />
      ) : null}
      <script
        type="application/ld+json"
        // Structured data is built entirely from server-validated fields.
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(indexing ? jsonLd : { ...jsonLd, offers: undefined }).replace(/</g,"\\u003c"),
        }}
      />
      <nav aria-label="Breadcrumb" className="text-xs opacity-60">
        <Link href="/">Home</Link>
        <span className="mx-1">/</span>
        <Link href="/products">Products</Link>
        {product.categoryName ? (
          <>
            <span className="mx-1">/</span>
            <Link href={`/products?categoryId=${product.categoryId}`}>{product.categoryName}</Link>
          </>
        ) : null}
        <span className="mx-1">/</span>
        <span>{product.name}</span>
      </nav>

      <div className="mt-6 grid gap-8 lg:grid-cols-2">
        <AddToCart variant={Number((await searchParams).variant)} product={product} />
        <ProductActions product={product}/>
        {product.collection&&<Link className="underline" href={"/products?collection="+encodeURIComponent(product.collection)}>{product.collection} →</Link>}
        {product.serial&&<p>Pay cash at delivery or pickup · ডেলিভারি বা সংগ্রহের সময় নগদ পরিশোধ করুন</p>}
        {!!product.related?.length&&<div className="flex flex-wrap gap-4">{(await Promise.all(product.related.filter(n=>n!==product.id).map(n=>fetchProduct(tenant.config.storefront.id,n)))).map(p=>p&&<Link key={p.id} className="underline" href={"/products/"+p.id}>{p.name} →</Link>)}</div>}
      </div>
    </div>
  );
}
