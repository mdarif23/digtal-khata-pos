import type { MetadataRoute } from "next";
import { titles, origin, alternate, englishOnly } from "@/lib/seo";
export default function sitemap(): MetadataRoute.Sitemap {
  return Object.keys(titles(false)).flatMap((path) =>
    (englishOnly(path) ? [""] : ["", "?lang=bn"]).map((suffix) => ({
      url: origin + path + suffix,
      alternates: { languages: alternate(path) },
    })),
  );
}
