import { readCatalog, STORE_PRODUCTS } from "../offline/db.js";
import { productCatalogScope } from "./catalog-scope.js";
export { loadProductsWithCache } from "../offline/catalog.js";

export async function readProductSnapshot<T>() {
  const scope = productCatalogScope();
  const products = await readCatalog<T>(STORE_PRODUCTS, scope);
  if (scope !== productCatalogScope()) throw Error("Register changed during barcode lookup.");
  return products;
}
