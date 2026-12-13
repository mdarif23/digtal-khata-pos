import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  ...(process.env.EZPOS_QUALIFICATION_BUILD==="1" && {distDir:".next/qualification"}),
  ...(process.env.EZPOS_PLAYWRIGHT_WEBSITE === "1" && { distDir: ".next/e2e" }),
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
