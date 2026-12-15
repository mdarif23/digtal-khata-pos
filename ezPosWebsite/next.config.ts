import type { NextConfig } from "next";
import path from "node:path";
import { readFileSync } from "node:fs";

const nextConfig: NextConfig = {
  ...(process.env.EZPOS_QUALIFICATION_BUILD==="1" && {distDir:".next/qualification"}),
  ...(process.env.EZPOS_PLAYWRIGHT_WEBSITE === "1" && { distDir: ".next/e2e" }),
  async headers() {
    return [
      {
        source: "/documentation/:edition(\\d+\\.\\d+\\.\\d+)/:file",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      {
        source: "/documentation/latest/:file",
        headers: [{ key: "Cache-Control", value: "public, max-age=0, must-revalidate" }],
      },
    ];
  },
  async rewrites() {
    const { version } = JSON.parse(readFileSync(path.join(__dirname, "public/documentation/manifest.json"), "utf8"));
    return [{ source: "/documentation/latest/:file", destination: "/documentation/" + version + "/:file" }];
  },
  experimental: { inlineCss: true },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    root: path.resolve(__dirname),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
