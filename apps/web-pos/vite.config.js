import { defineConfig } from "vite";
import path from "path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
export default defineConfig({
    plugins: [react(), tailwindcss(), {
            name: "ezpos-offline-shell",
            apply: "build",
            generateBundle(_, bundle) {
                // Include lazy checkout routes that may never be visited before an outage.
                const files = Object.keys(bundle).filter(name => /^assets\/[^/]+\.(js|css|woff2)$/.test(name));
                this.emitFile({ type: "asset", fileName: "offline-shell.json", source: JSON.stringify(files.sort()) });
            },
        }],
    // The website's POS link and the API's allowed origin both use this port.
    // Fail visibly on a conflict instead of silently serving an unusable login.
    server: { port: 5173, strictPort: true },
    resolve: {
        alias: {
            "@": path.resolve(__dirname, "./src"),
        },
    },
});
