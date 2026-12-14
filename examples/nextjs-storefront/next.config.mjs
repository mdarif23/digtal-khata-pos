import { fileURLToPath } from "node:url";

// Keep a parent workspace's lockfile and dependencies outside the sample shop.
const root = fileURLToPath(new URL(".", import.meta.url));
export default { turbopack: { root }, outputFileTracingRoot: root };
