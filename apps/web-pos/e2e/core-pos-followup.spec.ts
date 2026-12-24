import { expect, test } from "@playwright/test";
import { authHeaders, BACKEND, createSaleViaApi, injectSession, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("expands variants by keyboard and shows stock only at the selected branch", async ({ page, request }) => {
  test.setTimeout(105_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const unit = await request.post(`${BACKEND}/api/product/unit`, { headers, data: { unitName: "Branch piece", abbreviation: "bpc" } });
  expect(unit.status()).toBe(201);
  const unitBody = await unit.json();
  const unitId = Number(unitBody.data?.value ?? unitBody.data?.id ?? unitBody.id);
  const type = await request.post(`${BACKEND}/api/product/variant-type`, { headers, data: { variantTypeName: "Finish" } });
  expect(type.status()).toBe(201);
  const { data: { id: typeId } } = await type.json();
  const createdOptions = await request.post(`${BACKEND}/api/product/variant-option`, {
    headers, data: { variantTypeId: typeId, variantOptionName: ["Matte", "Gloss"] },
  });
  expect(createdOptions.status()).toBe(201);
  const { data: options } = await createdOptions.json();
  const name = "Branch variant item";
  const created = await request.post(`${BACKEND}/api/product`, { headers, data: {
    name, unitId, categoryId: null, brandId: null, description: "", hasVariants: true,
    productType: "physical", trackingType: "none", supplierId: null, status: "active",
    imageUrl: null, imageFile: null, source: "purchase",
    variants: options.map(({ id, value }: { id: number; value: string }, index: number) => ({
      sku: `AUDIT-${value}`, barcode: null, sellingPrice: 100, alertQuantity: 2,
      isDefault: index === 0, status: "active", quantity: 0, purchasePrice: 0,
      imageUrl: null, imageFile: null, batchNumber: "", expiryDate: null,
      options: [{ typeId, typeName: "Finish", optionId: id, value }],
    })),
  } });
  expect(created.status(), await created.text()).toBe(201);
  const { data: { productId } } = await created.json();
  const productDetail = await request.get(`${BACKEND}/api/product/${productId}`, { headers });
  expect(productDetail.ok()).toBe(true);
  const { variants } = await productDetail.json();
  const stocked = variants.find((variant: { sku: string }) => variant.sku === "AUDIT-Matte");
  const branch = await request.post(`${BACKEND}/api/locations`, { headers, data: { name: "Variant stock branch" } });
  expect(branch.status(), await branch.text()).toBe(201);
  const branchBody = await branch.json();
  const branchId = branchBody.data?.id ?? branchBody.data?.location?.id;
  expect(branchId).toBeTruthy();
  const branchHeaders = { ...headers, "X-Location-Id": String(branchId) };
  const purchase = await request.post(`${BACKEND}/api/purchases`, { headers: branchHeaders, data: {
    supplierId: null, purchaseDate: new Date().toISOString(), items: [{ variantId: stocked.id, quantity: 7, purchasePrice: 40 }],
  } });
  expect(purchase.status(), await purchase.text()).toBe(201);
  const { data: order } = await purchase.json();
  const purchased = await request.get(`${BACKEND}/api/purchases/${order.id}`, { headers: branchHeaders });
  expect(purchased.ok()).toBe(true);
  const { items } = await purchased.json();
  const received = await request.post(`${BACKEND}/api/purchases/receive`, { headers: branchHeaders, data: {
    purchaseId: order.id, paymentAmount: 0, paymentMethod: "cash",
    items: [{ itemId: items[0].id, trackingType: "none", receiveNow: 7, unitCost: 40, sellingPrice: 100, batches: [], serialNumbers: [] }],
  } });
  expect(received.status(), await received.text()).toBe(201);

  await injectSession(page.context(), business);
  await page.goto("/product");
  const toggle = page.getByRole("button", { name: `Variants for ${name}` });
  await expect(toggle).toBeVisible({ timeout: 20_000 });
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const stockCell = (sku: string) => page.getByRole("cell", { name: sku, exact: true }).locator("xpath=..").getByRole("cell").nth(5);
  await expect(stockCell("AUDIT-Matte")).toHaveText(/^0?$/);
  await page.getByRole("combobox", { name: "Active location" }).click();
  await page.getByRole("option", { name: "Variant stock branch" }).click();
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.press("Enter");
  await expect(stockCell("AUDIT-Matte")).toHaveText("7");
  await expect(stockCell("AUDIT-Gloss")).toHaveText(/^0?$/);
});

test("validates a bulk CSV and imports only the corrected file through the wizard", async ({ page, request }) => {
  test.setTimeout(100_000);
  const business = await seedBusiness(request);
  await injectSession(page.context(), business);

  async function validate(filename: string, rows: string[]) {
    await page.goto("/product/import");
    const upload = page.getByLabel("Choose product import file");
    await page.getByRole("link", { name: "Template (.xlsx)" }).focus();
    await page.keyboard.press("Tab");
    await expect(upload).toBeFocused();
    await upload.setInputFiles({
      name: filename, mimeType: "text/csv",
      buffer: Buffer.from(["product_name,unit,sku,selling_price", ...rows].join("\n")),
    });
    await expect(page.getByRole("combobox", { name: "Map product_name" })).toHaveValue("product_name");
    await expect(page.getByRole("combobox", { name: "Map selling_price" })).toHaveValue("selling_price");
    await page.getByRole("button", { name: "Save mapping & validate" }).press("Enter");
    await expect(page.getByText("Validation results", { exact: true })).toBeVisible();
  }

  await validate("invalid-products.csv", ["Bulk invalid price,Audit piece,CSV-ERR,garbage"]);
  await expect(page.getByRole("row").filter({ hasText: "Bulk invalid price" })).toContainText("error");
  await expect(page.getByRole("button", { name: "Import now" })).toBeDisabled();

  const names = ["Bulk imported cable", "Bulk imported adapter"];
  await validate("corrected-products.csv", names.map((name, index) => `${name},Audit piece,CSV-OK-${index + 1},${80 + index}`));
  const importNow = page.getByRole("button", { name: "Import now" });
  await expect(importNow).toBeEnabled();
  page.once("dialog", (confirm) => confirm.accept());
  await importNow.press("Enter");
  await expect(page.getByText("Import complete", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "View import history" }).click();
  await expect(page.getByText("corrected-products.csv", { exact: true })).toBeVisible();
  await page.goto("/product");
  for (const name of names) await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Bulk invalid price", { exact: true })).toHaveCount(0);
});

test("refunds the surplus of a cheaper replacement in cash", async ({ page, request }) => {
  test.setTimeout(80_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const original = await seedProduct(request, business, "Exchange original with surplus", 3);
  const replacement = await seedProduct(request, business, "Exchange cheaper replacement", 3, "none", 65);
  const { data: { sale } } = await createSaleViaApi(request, business, {
    variantId: original.variantId, customerId: null, payments: [{ method: "cash", amount: 100 }],
  });
  await injectSession(page.context(), business);
  await page.goto("/sales");
  await page.getByRole("row").filter({ hasText: sale.invoiceNumber }).getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "Exchange items" }).click();
  const exchange = page.getByRole("dialog", { name: `Exchange — ${sale.invoiceNumber}` });
  await exchange.getByRole("checkbox", { name: /Exchange original with surplus/ }).check();
  await exchange.getByPlaceholder("Search products to add (name, SKU, barcode)…").fill("Exchange cheaper replacement");
  await exchange.getByRole("button", { name: /Exchange cheaper replacement/ }).click();
  await expect(exchange.getByText("Refund to customer", { exact: true })).toBeVisible();
  await exchange.getByRole("combobox", { name: "Refund method for the surplus" }).selectOption("cash");
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.url() === `${BACKEND}/api/sales/${sale.id}/exchange` && res.request().method() === "POST"),
    exchange.getByRole("button", { name: "Record exchange" }).press("Enter"),
  ]);
  expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().postDataJSON().refundMethod).toBe("cash");
  const { data } = await response.json();
  expect(data).toMatchObject({ difference: -35, refundId: expect.any(Number) });
  const refundId = Number(data.refundId);
  if (!Number.isSafeInteger(refundId) || !Number.isSafeInteger(business.businessId)) {
    throw new Error("Expected integer identifiers from the test business");
  }
  runE2ESql(`DO $$ BEGIN
    IF current_database() <> 'ezpos_test' OR NOT EXISTS (
      SELECT 1 FROM sale_refund_allocations
      WHERE business_id = ${business.businessId} AND refund_id = ${refundId}
        AND kind = 'cash' AND amount = 35 AND status = 'completed'
    ) THEN RAISE EXCEPTION 'Expected a completed cash allocation for the exchange surplus'; END IF;
  END $$;`);
  await expect(exchange).not.toBeVisible();

  for (const [variantId, quantity] of [[original.variantId, 3], [replacement.variantId, 2]]) {
    const response = await request.get(`${BACKEND}/api/variant/${variantId}/sell-units`, { headers });
    expect(response.ok(), await response.text()).toBe(true);
    const { data } = await response.json();
    expect(data.units.find((unit: { uomConversionId: number | null }) => unit.uomConversionId === null).availablePackages).toBe(quantity);
  }
});
