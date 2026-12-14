import { expect, test } from "@playwright/test";
import { authHeaders, BACKEND, injectSession, seedBusiness, seedProduct } from "./helpers";

const viewports = [
  { width: 1920, height: 1080 },
  { width: 1366, height: 768 },
  { width: 1280, height: 720 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
];

test("core POS routes fit all six viewport widths", async ({ page, request }, testInfo) => {
  test.setTimeout(150_000);
  const business = await seedBusiness(request);
  const productName = `Layout check ${Date.now()}`;
  const { productId, variantId } = await seedProduct(request, business, productName);
  const result = await request.post(`${BACKEND}/api/purchases`, {
    headers: authHeaders(business),
    data: {
      supplierId: null,
      purchaseDate: new Date().toISOString(),
      items: [{ variantId, quantity: 10, purchasePrice: 5 }],
    },
  });
  expect(result.status()).toBe(201);
  const { data: order } = await result.json();
  await injectSession(page.context(), business);

  const routes = [
    { path: "/", label: "checkout", ready: page.getByText(productName, { exact: true }).first() },
    { path: "/sales", label: "sales", ready: page.getByRole("heading", { name: "Sales", exact: true }) },
    { path: "/product/addproduct", label: "add-product", ready: page.getByRole("heading", { name: "Add a product" }) },
    { path: `/product/${productId}/edit`, label: "edit-product", ready: page.getByRole("heading", { name: "Edit product", exact: true }) },
    { path: "/product", label: "products", ready: page.getByText(productName, { exact: true }).first() },
    { path: "/purchases", label: "create-purchase", ready: page.getByRole("heading", { name: "New purchase order" }) },
    { path: `/receive-items/${order.id}`, label: "receive-purchase", ready: page.getByRole("heading", { name: "Receive purchase items" }) },
    { path: "/purchases-list", label: "purchase-list", ready: page.getByRole("heading", { name: "Purchase orders" }) },
  ];
  const responses: { path: string; status: number }[] = [];
  const pageErrors: string[] = [];
  const layouts: { route: string; viewport: string; documentWidth: number; readyMs: number }[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/") && response.status() >= 400) {
      responses.push({ path, status: response.status() });
    }
  });

  for (const route of routes) {
    await page.setViewportSize(viewports[1]);
    const started = Date.now();
    await page.goto(route.path);
    await expect(route.ready).toBeVisible({ timeout: 25_000 });
    const readyMs = Date.now() - started;
    if (route.label === "checkout") {
      const setup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
      await setup.getByRole("button", { name: "Not now" }).click();
    }
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      const size = `${viewport.width}x${viewport.height}`;
      layouts.push({ route: route.label, viewport: size, documentWidth, readyMs });
      expect.soft(documentWidth, `${route.label} at ${size}`).toBeLessThanOrEqual(viewport.width);
      if (viewport.width === 390 || viewport.width === 1366) {
        const name = `${route.label}-${size}`;
        const path = testInfo.outputPath(`${name}.png`);
        await page.screenshot({ path });
        await testInfo.attach(name, { path, contentType: "image/png" });
      }
    }
  }
  await testInfo.attach("layout-and-network", {
    body: JSON.stringify({ layouts, pageErrors, responses }, null, 2),
    contentType: "application/json",
  });
  expect(pageErrors).toEqual([]);
});
