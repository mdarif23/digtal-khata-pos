import { registerScope } from "../offline/db.js";

// Cache identity must be available without loading the offline sync engine.
export const productCatalogScope = () => registerScope("products");
