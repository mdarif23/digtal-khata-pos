import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // The channel pilot and documentation runners load these QA tools as CommonJS.
  {
    files: [
      "channel-accessibility.cjs",
      "{developers,documentation,integrations,webhooks}.browser.cjs",
    ],
    languageOptions: { sourceType: "commonjs" },
    rules: {
      "@typescript-eslint/no-require-imports": [
        "error",
        {
          allow: [
            "^node:(assert/strict|crypto|fs|os|path)$",
            "^(esbuild|fs|tailwindcss)$",
            "^\\.\\./ezPosBackend/node_modules/puppeteer$",
            "^\\./channel-accessibility\\.cjs$",
            "^\\./public/documentation/manifest\\.json$",
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
