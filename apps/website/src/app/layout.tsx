import { Views } from "@/components/marketing/views";
import { language } from "@/lib/language";
import { downloadPreview } from "@/lib/download-preview";
import { Locale } from "@/components/locale";
import type { Metadata } from "next";
import { Suspense } from "react";
import localFont from "next/font/local";
import "@fontsource-variable/noto-sans-bengali";
import "./globals.css";
import { SiteHeader } from "@/components/layout/site-header";
import { SiteFooter } from "@/components/layout/site-footer";
import { AuthProvider } from "@/components/providers/auth-provider";

import { headers } from "next/headers";
import { titles, description, origin, alternate, englishOnly } from "@/lib/seo";
const inter = localFont({
  src: "../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
  weight: "100 900",
  display: "swap",
  variable: "--ez-inter",
});
export async function generateMetadata(): Promise<Metadata> {
  const path = (await headers()).get("x-ez-path") ?? "/",
    bn = !englishOnly(path) && (await language()),
    name = titles(bn)[path];
  const base = {
    metadataBase: new URL(origin),
    title: { default: "ezPos", template: "%s · ezPos" },
  };
  if (!name) return { ...base, robots: { index: false, follow: false } };
  const title = name + " · ezPos",
    summary = description(path, bn),
    canonical = bn ? alternate(path).bn : origin + path;
  return {
    ...base,
    title: { default: title, template: "%s · ezPos" },
    description: summary,
    alternates: { canonical, languages: alternate(path) },
    openGraph: {
      title,
      description: summary,
      url: canonical,
      siteName: "ezPos",
      locale: bn ? "bn_BD" : "en_BD",
      type: "website",
    },
  };
}
export const instant = false;
export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <Suspense fallback={null}>
      <LocalizedLayout>{children}</LocalizedLayout>
    </Suspense>
  );
}
async function LocalizedLayout({ children }: { children: React.ReactNode }) {
  const bn = await language(),
    path = (await headers()).get("x-ez-path") ?? "/",
    name = titles(bn)[path];
  return (
    <html lang={bn ? "bn" : "en"} className={inter.variable + " h-full"}>
      <body className="flex min-h-full flex-col bg-white font-sans text-slate-900 antialiased">
        {name && (
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify({
                "@context": "https://schema.org",
                "@graph":
                  path === "/"
                    ? [
                        { "@type": "Organization", name: "ezPos", url: origin },
                        {
                          "@type": "SoftwareApplication",
                          name: "ezPos",
                          applicationCategory: "BusinessApplication",
                          operatingSystem: "Web",
                        },
                      ]
                    : [
                        {
                          "@type": "BreadcrumbList",
                          itemListElement: [
                            {
                              "@type": "ListItem",
                              position: 1,
                              name: "ezPos",
                              item: bn ? alternate("/").bn : origin + "/",
                            },
                            {
                              "@type": "ListItem",
                              position: 2,
                              name,
                              item:
                                bn && !englishOnly(path)
                                  ? alternate(path).bn
                                  : origin + path,
                            },
                          ],
                        },
                      ],
              }).replaceAll("<", "\\u003c"),
            }}
          />
        )}
        <Locale value={bn}>
          <AuthProvider>
            <a
              href="#main-content"
              className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-indigo-600 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
            >
              {bn ? "মূল অংশে যান" : "Skip to content"}
            </a>
            {/* The header reads usePathname(); dynamic routes prerender their
              shell, so URL data must sit behind a Suspense boundary. */}
            <Suspense fallback={null}>
              <Views />
              <SiteHeader />
            </Suspense>
            <main id="main-content" className="flex-1">
              {children}
            </main>
            <SiteFooter showDownloads={downloadPreview((await headers()).get("host"))} />
          </AuthProvider>
        </Locale>
      </body>
    </html>
  );
}
