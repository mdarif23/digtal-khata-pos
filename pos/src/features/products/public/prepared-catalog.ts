// Offline preparation loads this entry lazily. Including the live actions here
// can make the bundled namespace read them before the cart has initialized.
export { readPreparedProducts } from "../hooks/useProducts.js";
