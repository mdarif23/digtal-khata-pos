import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { authHeaders, BACKEND, createCustomer, createSaleViaApi, injectSession, seedBusiness, seedProduct } from "./helpers";

function writeResponse(page: Page, path: string, method = "POST") {
  return page.waitForResponse((response) =>
    response.url() === `${BACKEND}/api${path}` && response.request().method() === method,
  );
}

async function setupRegister(page: Page) {
  await page.goto("/");
  const setup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
  await Promise.all([
    page.waitForEvent("load"),
    setup.getByRole("button", { name: "Yes, set up this PC" }).click(),
  ]);
  await expect(page.getByRole("heading", { name: "Point of sale" })).toBeVisible();
  await expect(setup).not.toBeVisible();
}

test("runs product, purchase, split receiving, checkout and refund through the browser", async ({ page, request }) => {
  test.setTimeout(150_000);
  page.setDefaultTimeout(12_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const tag = Date.now();
  const unit = `Retail piece ${tag}`;
  const name = `Retail item ${tag}`;
  const updatedName = `${name} revised`;
  const supplier = `Retail supplier ${tag}`;
  const unitSetup = await request.post(`${BACKEND}/api/product/unit`, { headers, data: { unitName: unit, abbreviation: `r${tag % 100000}` } });
  expect(unitSetup.status()).toBe(201);
  const supplierSetup = await request.post(`${BACKEND}/api/contacts/supplier`, {
    headers, data: { supplierName: supplier, phone: "+8801711000000", email: null, address: null },
  });
  expect(supplierSetup.status()).toBe(201);
  const supplierId = (await supplierSetup.json()).data.supplierId;
  await injectSession(page.context(), business);

  await page.goto("/product/addproduct");
  await page.getByRole("textbox", { name: "Product Name" }).fill(name);
  await page.getByRole("combobox", { name: "Product Unit" }).click();
  await page.getByRole("option", { name: unit }).click();
  await page.getByRole("combobox", { name: "Tracking Type" }).click();
  await page.getByRole("option", { name: "None", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Selling price" }).fill("120");
  const productWrite = writeResponse(page, "/product");
  await page.getByRole("button", { name: "Create Product" }).click();
  const createdProduct = await productWrite;
  expect(createdProduct.status(), await createdProduct.text()).toBe(201);
  const productId = (await createdProduct.json()).data.productId;

  await page.goto(`/product/${productId}/edit`);
  const productName = page.getByRole("textbox", { name: "Product Name" });
  await expect(productName).toHaveValue(name);
  await productName.fill(updatedName);
  await page.getByRole("link", { name: "Products", exact: true }).click();
  await page.getByRole("dialog", { name: "Discard unsaved changes?" }).getByRole("button", { name: "Keep editing" }).click();
  await expect(productName).toHaveValue(updatedName);
  const productUpdate = writeResponse(page, `/product/${productId}`, "PUT");
  await page.getByRole("button", { name: "Update Product" }).click();
  expect((await productUpdate).status()).toBe(200);
  await expect(page).toHaveURL(/\/product$/);
  await page.getByRole("textbox", { name: "Search products" }).fill(updatedName);
  await expect(page.getByText(updatedName, { exact: true }).first()).toBeVisible();

  await page.goto("/purchases");
  await page.getByRole("button", { name: new RegExp(updatedName) }).click();
  await page.getByRole("combobox", { name: "Purchase source" }).selectOption("supplier");
  await page.getByRole("combobox", { name: /^supplier/i }).selectOption(String(supplierId));
  await page.getByRole("spinbutton", { name: `${updatedName} quantity` }).fill("10");
  await page.getByRole("spinbutton", { name: `${updatedName} unit cost` }).fill("80");
  const purchaseWrite = writeResponse(page, "/purchases");
  await page.getByRole("button", { name: "Create purchase order" }).click();
  const purchase = await purchaseWrite;
  expect(purchase.status(), await purchase.text()).toBe(201);
  const { data: order } = await purchase.json();
  await expect(page.getByRole("row").filter({ hasText: order.purchaseOrderNumber })).toBeVisible();

  async function quantityAndBalance(received: number, paid: number, due: number) {
    const response = await request.get(`${BACKEND}/api/purchases/${order.id}`, { headers });
    expect(response.ok()).toBe(true);
    const { purchase, items } = await response.json();
    expect(Number(items[0].receivedQuantity)).toBe(received);
    expect(Number(items[0].availableStock ?? 0)).toBe(received);
    expect(Number(purchase.paidAmount)).toBe(paid);
    expect(Number(purchase.dueAmount)).toBe(due);
  }
  await quantityAndBalance(0, 0, 800);

  await page.getByRole("textbox", { name: "Search purchase orders" }).fill(order.purchaseOrderNumber);
  await page.getByTestId(`purchase-details-${order.id}`).click();
  await page.getByRole("button", { name: "Print / PDF" }).click();
  const purchasePreview = page.getByRole("dialog", { name: "Purchase order preview" });
  await expect(purchasePreview.frameLocator('iframe[data-testid="purchase-document-preview"]').getByText(updatedName, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await page.getByRole("row").filter({ hasText: order.purchaseOrderNumber }).getByRole("button", { name: "Receive", exact: true }).click();
  const receiveQuantity = page.getByRole("spinbutton", { name: /receive quantity/i });
  await receiveQuantity.fill("6");
  await page.getByRole("spinbutton", { name: "Payment amount" }).fill("200");
  const firstReceipt = writeResponse(page, "/purchases/receive");
  await page.getByRole("button", { name: "Receive items and update stock" }).click();
  expect((await firstReceipt).status()).toBe(201);
  await expect(page).toHaveURL(/\/purchases-list$/);
  await quantityAndBalance(6, 200, 600);
  await page.getByRole("row").filter({ hasText: order.purchaseOrderNumber }).getByRole("button", { name: "Receive", exact: true }).click();
  await expect(receiveQuantity).toHaveValue("4");
  const secondReceipt = writeResponse(page, "/purchases/receive");
  await page.getByRole("button", { name: "Receive items and update stock" }).click();
  expect((await secondReceipt).status()).toBe(201);
  await expect(page).toHaveURL(/\/purchases-list$/);
  await quantityAndBalance(10, 200, 600);

  await setupRegister(page);
  await page.getByText(updatedName, { exact: true }).first().click();
  const cartQuantity = page.getByRole("spinbutton", { name: "Quantity", exact: true });
  await cartQuantity.fill("3");
  await cartQuantity.press("Enter");
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("360");
  const saleWrite = writeResponse(page, "/sales");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  const saleResult = await saleWrite;
  expect(saleResult.status(), await saleResult.text()).toBe(201);
  const { data: sale } = await saleResult.json();
  expect(sale.sale.finalTotal).toBe(360);
  await expect(page.getByText("Sale Completed Successfully!")).toBeVisible();

  await page.goto("/sales");
  await page.getByRole("textbox", { name: "Search sales" }).fill(sale.sale.invoiceNumber);
  await page.getByRole("row").filter({ hasText: sale.sale.invoiceNumber }).getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "Print Receipt", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "Document Preview & Print" });
  await expect(preview.frameLocator('iframe[title="Receipt preview"]').getByText(sale.sale.invoiceNumber, { exact: true })).toBeVisible();
  await preview.getByRole("button", { name: "Close", exact: true }).last().click();
  await page.getByRole("button", { name: "Refund entire sale" }).click();
  await page.getByRole("spinbutton", { name: /return quantity for/i }).fill("1");
  await page.getByRole("combobox", { name: "Return reason" }).click();
  await page.getByRole("option", { name: "Customer changed their mind" }).click();
  await page.getByRole("combobox", { name: "Stock disposition" }).click();
  await page.getByRole("option", { name: /^Restock/ }).click();
  const refundWrite = writeResponse(page, `/sold_products/refunds_all/${sale.sale.id}`);
  await page.getByRole("button", { name: "Record return" }).click();
  const refund = await refundWrite;
  expect(refund.ok(), await refund.text()).toBe(true);

  const variantId = sale.receipt.items[0].variantId;
  const products = await request.get(`${BACKEND}/api/variant/${variantId}/sell-units`, { headers });
  expect(products.ok()).toBe(true);
  expect((await products.json()).data.units.find((entry: { uomConversionId: number | null }) => entry.uomConversionId === null).availablePackages).toBe(8);
  const profit = await request.get(`${BACKEND}/api/reports/financial/profit?startDate=2020-01-01&endDate=2030-12-31`, { headers });
  expect(profit.ok()).toBe(true);
  const { data: { totals } } = await profit.json();
  expect(Number(totals.totalRefundMoney)).toBe(120);
  expect(Number(totals.totalRestockedCost)).toBe(80);
  expect(Number(totals.adjustedGrossProfit)).toBe(80);

  await page.goto("/due-management");
  await page.getByRole("tab", { name: "Supplier payables" }).click();
  await page.getByRole("button", { name: `Actions for purchase ${order.purchaseOrderNumber}` }).click();
  await page.getByRole("menuitem", { name: "Record payment" }).click();
  const supplierPayment = page.getByRole("dialog", { name: "Record supplier payment" });
  await supplierPayment.getByRole("spinbutton", { name: "Amount", exact: true }).fill("100");
  const supplierPaymentWrite = writeResponse(page, "/due-management/supplier-payment");
  await supplierPayment.getByRole("button", { name: "Record payment" }).click();
  const paid = await supplierPaymentWrite;
  expect(paid.status(), await paid.text()).toBe(201);
  expect(Number((await paid.json()).data.outstandingAfter)).toBe(500);

  await page.goto(`/purchase-return/${order.id}`);
  await page.getByRole("spinbutton", { name: /return quantity for/i }).fill("1");
  const supplierReturnWrite = writeResponse(page, "/purchase-return");
  await page.getByRole("button", { name: "Process purchase return" }).click();
  const supplierReturn = await supplierReturnWrite;
  expect(supplierReturn.status(), await supplierReturn.text()).toBe(201);
  const finalDetail = await request.get(`${BACKEND}/api/purchases/${order.id}`, { headers });
  expect(finalDetail.ok()).toBe(true);
  const finalOrder = await finalDetail.json();
  expect(Number(finalOrder.purchase.dueAmount)).toBe(420);
  expect(Number(finalOrder.items[0].availableStock)).toBe(7);
});

test("cancels the outstanding quantity after a short delivery", async ({ page, request }) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(12_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const { variantId } = await seedProduct(request, business, `Short delivery ${Date.now()}`, 0);
  const created = await request.post(`${BACKEND}/api/purchases`, {
    headers,
    data: {
      supplierId: null,
      purchaseDate: new Date().toISOString(),
      items: [{ variantId, quantity: 3, purchasePrice: 50 }],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { data: order } = await created.json();
  await injectSession(page.context(), business);
  await page.goto(`/receive-items/${order.id}`);
  await page.getByRole("spinbutton", { name: /receive quantity/i }).fill("2");
  const received = writeResponse(page, "/purchases/receive");
  await page.getByRole("button", { name: "Receive items and update stock" }).click();
  expect((await received).status()).toBe(201);
  await expect(page).toHaveURL(/\/purchases-list$/);

  const orderRow = page.getByRole("row").filter({ hasText: order.purchaseOrderNumber });
  await orderRow.getByRole("button", { name: "Receive", exact: true }).click();
  await page.getByRole("button", { name: "Resolve…" }).click();
  const dialog = page.getByRole("dialog", { name: "Resolve outstanding quantity" });
  await expect(dialog).toContainText("1 outstanding of 3 ordered");
  await dialog.getByRole("radio", { name: /^Cancel outstanding/ }).check();
  await dialog.getByRole("combobox", { name: "Cancellation cause" }).selectOption("supplier_shortage");
  await dialog.getByRole("textbox", { name: /reason/i }).fill("Supplier could only deliver two units");
  const resolved = writeResponse(page, `/purchases/${order.id}/outstanding-resolution`);
  await dialog.getByRole("button", { name: "Record resolution" }).click();
  const resolution = await resolved;
  expect(resolution.ok(), await resolution.text()).toBe(true);
  const { data } = await resolution.json();
  expect(Number(data.cancelledValue)).toBe(50);
  expect(Number(data.dueAmount)).toBe(100);
  expect(Number(data.resolved[0].outstandingAfter)).toBe(0);
  await expect(dialog).not.toBeVisible();

  const detail = await request.get(`${BACKEND}/api/purchases/${order.id}`, { headers });
  expect(detail.ok(), await detail.text()).toBe(true);
  const { purchase, items } = await detail.json();
  expect(Number(purchase.dueAmount)).toBe(100);
  expect(Number(items[0].receivedQuantity)).toBe(2);
  expect(Number(items[0].availableStock)).toBe(2);
});

test("downloads a purchase order as a PDF from the browser preview", async ({ page, request }) => {
  test.setTimeout(90_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const { variantId } = await seedProduct(request, business, "PDF purchase item", 0);
  const created = await request.post(`${BACKEND}/api/purchases`, {
    headers, data: {
      supplierId: null, purchaseDate: new Date().toISOString(),
      items: [{ variantId, quantity: 1, purchasePrice: 50 }],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { data: order } = await created.json();
  await injectSession(page.context(), business);
  await page.goto("/purchases-list");
  await page.getByTestId(`purchase-details-${order.id}`).click();
  await page.getByRole("button", { name: "Print / PDF" }).click();
  const preview = page.getByRole("dialog", { name: "Purchase order preview" });
  await expect(preview.frameLocator('iframe[data-testid="purchase-document-preview"]')
    .getByText("PDF purchase item", { exact: true })).toBeVisible();

  const [file] = await Promise.all([
    page.waitForEvent("download", { timeout: 45_000 }),
    preview.getByRole("button", { name: "Download PDF" }).click(),
  ]);
  expect(file.suggestedFilename()).toBe(`${order.purchaseOrderNumber}.pdf`);
  const contents = await readFile(await file.path());
  expect(contents.subarray(0, 5).toString()).toBe("%PDF-");
});

test("searches purchase orders by line product and restores the unfiltered list", async ({ page, request }) => {
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const invoices: string[] = [];
  for (const name of ["Searchable cobalt bolts", "Searchable copper bolts"]) {
    const { variantId } = await seedProduct(request, business, name, 0);
    const write = await request.post(`${BACKEND}/api/purchases`, {
      headers, data: {
        supplierId: null, purchaseDate: new Date().toISOString(),
        items: [{ variantId, quantity: 1, purchasePrice: 50 }],
      },
    });
    expect(write.status(), await write.text()).toBe(201);
    invoices.push((await write.json()).data.purchaseOrderNumber);
  }
  await injectSession(page.context(), business);
  await page.goto("/purchases-list");
  const search = page.getByRole("textbox", { name: "Search purchase orders" });
  const cobalt = page.getByRole("row").filter({ hasText: invoices[0]! });
  const copper = page.getByRole("row").filter({ hasText: invoices[1]! });
  await expect(cobalt).toBeVisible();
  await expect(copper).toBeVisible();
  await search.fill("cobalt bolts");
  await expect(copper).toHaveCount(0);
  await expect(cobalt).toBeVisible();
  await search.fill(invoices[1]!);
  await expect(cobalt).toHaveCount(0);
  await expect(copper).toBeVisible();
  await search.clear();
  await expect(cobalt).toBeVisible();
  await expect(copper).toBeVisible();
});

test("exports filtered products and explicitly selected products", async ({ page, request }) => {
  const business = await seedBusiness(request);
  const tag = Date.now();
  const included = `CSV included ${tag}`;
  const excluded = `CSV excluded ${tag}`;
  await seedProduct(request, business, included, 7);
  await seedProduct(request, business, excluded, 3);
  await injectSession(page.context(), business);
  await page.goto("/product");
  await expect(page.getByText(excluded, { exact: true }).first()).toBeVisible();
  const search = page.getByRole("textbox", { name: "Search products" });
  await search.fill(included);
  await expect(page.getByText(included, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(excluded, { exact: true })).toHaveCount(0);
  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV", exact: true }).click();
  const contents = await readFile(await (await file).path(), "utf8");
  expect(contents.trim().split(/\r?\n/)).toHaveLength(2);
  expect(contents).toContain(`"${included}"`);
  expect(contents).not.toContain(excluded);

  await search.clear();
  await expect(page.getByText(excluded, { exact: true }).first()).toBeVisible();
  await page.getByRole("checkbox", { name: `Select ${excluded}` }).check();
  const selectedFile = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export selected (1)" }).click();
  const selected = await readFile(await (await selectedFile).path(), "utf8");
  expect(selected.trim().split(/\r?\n/)).toHaveLength(2);
  expect(selected).toContain(`"${excluded}"`);
  expect(selected).not.toContain(included);
});

test("generates unique variant combinations and persists default and price edits", async ({ page, request }) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(15_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const unit = await request.post(`${BACKEND}/api/product/unit`, {
    headers, data: { unitName: "Variant piece", abbreviation: "vpc" },
  });
  expect(unit.status()).toBe(201);
  for (const [dimension, values] of [["Fit", ["Regular", "Wide"]], ["Finish", ["Matte", "Gloss"]]] as const) {
    const type = await request.post(`${BACKEND}/api/product/variant-type`, {
      headers, data: { variantTypeName: dimension },
    });
    expect(type.status()).toBe(201);
    const { data: { id } } = await type.json();
    const options = await request.post(`${BACKEND}/api/product/variant-option`, {
      headers, data: { variantTypeId: id, variantOptionName: values },
    });
    expect(options.status()).toBe(201);
  }
  await injectSession(page.context(), business);
  await page.goto("/product/addproduct");
  await page.getByRole("textbox", { name: "Product Name" }).fill("Browser variant item");
  await page.getByRole("combobox", { name: "Product Unit" }).click();
  await page.getByRole("option", { name: "Variant piece" }).click();
  await page.getByRole("combobox", { name: "Tracking Type" }).click();
  await page.getByRole("option", { name: "None", exact: true }).click();
  await page.getByRole("switch", { name: "Multiple variants" }).click();
  const dimensions = page.getByRole("combobox", { name: "Select variant options" });
  for (const label of ["Fit", "Finish"]) {
    await dimensions.fill(label);
    await page.getByRole("option", { name: label, exact: true }).click();
  }
  await page.getByText("Available combinations", { exact: true }).click();
  await expect(page.getByText("4 total", { exact: true })).toBeVisible();
  const add = page.getByRole("button", { name: "Add all missing" });
  await add.click();
  await expect(add).toBeDisabled();
  const combinations = page.getByRole("table", { name: "Product variant combinations and their pricing" });
  await expect(combinations.getByRole("radio")).toHaveCount(4);
  for (const price of await combinations.getByRole("spinbutton").all()) await price.fill("100");
  const preferredOption = { name: /Wide.*Gloss|Gloss.*Wide/ };
  const preferred = combinations.getByRole("radio", preferredOption);
  await preferred.check();
  const created = writeResponse(page, "/product");
  await page.getByRole("button", { name: "Create Product" }).click();
  const product = await created;
  expect(product.status(), await product.text()).toBe(201);
  const productId = (await product.json()).data.productId;

  await page.goto(`/product/${productId}/edit`);
  await expect(preferred).toBeChecked();
  const preferredPrice = combinations.getByRole("row")
    .filter({ has: page.getByRole("radio", preferredOption) })
    .getByRole("spinbutton");
  await preferredPrice.fill("155");
  const updated = writeResponse(page, `/product/${productId}`, "PUT");
  await page.getByRole("button", { name: "Update Product" }).click();
  const saved = await updated;
  expect(saved.ok(), await saved.text()).toBe(true);
  await expect(page).toHaveURL(/\/product$/);
  await page.goto(`/product/${productId}/edit`);
  await expect(preferred).toBeChecked();
  await expect(preferredPrice).toHaveValue("155");
  await expect(combinations.getByRole("radio")).toHaveCount(4);

});

test("manages a packaging unit and locks its factor after a package sale", async ({ page, request }) => {
  test.setTimeout(110_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const { productId, variantId } = await seedProduct(request, business, "Browser packaged item", 24);
  const packaging = await request.post(`${BACKEND}/api/product/unit`, {
    headers, data: { unitName: "Browser box", abbreviation: "bbx" },
  });
  expect(packaging.status()).toBe(201);
  await injectSession(page.context(), business);
  await page.goto(`/product/${productId}/edit`);
  await page.getByRole("button", { name: "Add packaging unit" }).click();
  const add = page.getByRole("dialog", { name: "Add packaging unit" });
  await add.getByRole("combobox", { name: "Unit", exact: true }).click();
  await page.getByRole("option", { name: /Browser box/ }).click();
  await add.getByRole("spinbutton", { name: "Contains (qty of base unit)" }).fill("12");
  const created = writeResponse(page, `/product/${productId}/uom`);
  await add.getByRole("button", { name: "Add packaging unit" }).click();
  expect((await created).status()).toBe(201);
  await expect(add).not.toBeVisible();

  const row = page.getByRole("row", { name: /Browser box/ });
  await expect(row).toHaveAttribute("data-status", "active");
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit Browser box" });
  await expect(edit.getByRole("spinbutton", { name: "Contains (qty of base unit)" })).toHaveValue("12");
  await edit.getByRole("spinbutton", { name: "Sale price (optional)" }).fill("1100");
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(edit).not.toBeVisible();
  await row.getByRole("button", { name: "Deactivate" }).click();
  await expect(row).toHaveAttribute("data-status", "inactive");
  await row.getByRole("button", { name: "Reactivate" }).click();
  await expect(row).toHaveAttribute("data-status", "active");

  const detail = await request.get(`${BACKEND}/api/product/${productId}/uom`, { headers });
  expect(detail.ok(), await detail.text()).toBe(true);
  expect((await detail.json()).data.units).toMatchObject([
    { unitName: "Browser box", conversionFactor: 12, salePrice: 1100, status: "active" },
  ]);

  await setupRegister(page);
  await page.getByText("Browser packaged item", { exact: true }).first().click();
  await page.getByRole("button", { name: "Change sell unit" }).click();
  await page.getByRole("button", { name: /^Browser box/ }).click();
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("1100");
  const sold = writeResponse(page, "/sales");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  const sale = await sold;
  expect(sale.status(), await sale.text()).toBe(201);
  expect(sale.request().postDataJSON().items[0].uomConversionId).toEqual(expect.any(Number));
  await expect(page.getByText("Sale Completed Successfully!")).toBeVisible();

  await page.goto(`/product/${productId}/edit`);
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const locked = edit.getByRole("spinbutton", { name: /contains.*locked/i });
  await expect(locked).toBeDisabled();
  await expect(locked).toHaveValue("12");
  await expect(edit.getByRole("spinbutton", { name: "Sale price (optional)" })).toBeEnabled();
  const availability = await request.get(`${BACKEND}/api/variant/${variantId}/sell-units`, { headers });
  expect(availability.ok(), await availability.text()).toBe(true);
  expect((await availability.json()).data.units.find((unit: { uomConversionId: number | null }) => unit.uomConversionId === null).availablePackages).toBe(12);
});

test("holds a cart, resumes it, records a due sale and takes a partial collection", async ({ page, request }) => {
  test.setTimeout(100_000);
  page.setDefaultTimeout(12_000);
  const business = await seedBusiness(request);
  const tag = Date.now();
  const product = `Held item ${tag}`;
  const customer = `Credit customer ${tag}`;
  const customerId = await createCustomer(request, business, customer);
  await seedProduct(request, business, product);
  await injectSession(page.context(), business);
  await setupRegister(page);
  await page.getByText(product, { exact: true }).first().click();
  const charge = page.getByRole("button", { name: /charge customer/i });
  await expect(charge).toBeEnabled();
  const hold = writeResponse(page, "/held-sales");
  await page.keyboard.press("F2");
  expect((await hold).ok()).toBe(true);
  await expect(charge).toBeDisabled();
  await page.keyboard.press("F3");
  const held = page.getByRole("dialog", { name: "Held Carts" });
  await held.getByText("1 items", { exact: true }).click();
  await expect(charge).toBeEnabled();

  await page.getByPlaceholder("Select a customer").fill(customer);
  await page.getByRole("option", { name: new RegExp(customer) }).click();
  await charge.click();
  await page.getByRole("button", { name: "Due", exact: true }).click();
  const saleWrite = writeResponse(page, "/sales");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  const sale = await saleWrite;
  expect(sale.status(), await sale.text()).toBe(201);
  const { data } = await sale.json();
  expect(data.receipt.customer.id).toBe(customerId);
  expect(data.receipt.dueAmount).toBe(100);
  await expect(page.getByText("Sale Completed Successfully!")).toBeVisible();

  await page.goto("/due-management");
  await page.getByRole("button", { name: `Actions for invoice ${data.sale.invoiceNumber}` }).click();
  await page.getByRole("menuitem", { name: "Record payment" }).click();
  const collect = page.getByRole("dialog", { name: "Record collection" });
  await collect.getByRole("spinbutton", { name: "Amount", exact: true }).fill("40");
  const paymentWrite = writeResponse(page, "/due-management/customer-payment");
  await collect.getByRole("button", { name: "Record payment" }).click();
  const payment = await paymentWrite;
  expect(payment.status(), await payment.text()).toBe(201);
  expect(Number((await payment.json()).data.outstandingAfter)).toBe(60);
  await expect(collect).not.toBeVisible();
  const receipt = await request.get(`${BACKEND}/api/sales/${data.sale.id}/receipt`, { headers: authHeaders(business) });
  expect(receipt.ok()).toBe(true);
  expect(Number((await receipt.json()).dueAmount)).toBe(60);
});

test("switching branches changes the stock shown in Products and the register", async ({ page, request }) => {
  test.setTimeout(90_000);
  const business = await seedBusiness(request);
  const name = `Branch stock ${Date.now()}`;
  await seedProduct(request, business, name, 4);
  const branch = await request.post(`${BACKEND}/api/locations`, {
    headers: authHeaders(business), data: { name: "Branch without stock" },
  });
  expect(branch.status(), await branch.text()).toBe(201);
  await injectSession(page.context(), business);
  await page.goto("/product");
  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row.getByText("In stock", { exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Active location" }).click();
  await page.getByRole("option", { name: "Branch without stock" }).click();
  await expect(row.getByText("Out of stock", { exact: true })).toBeVisible();
  await setupRegister(page);
  const unavailableCard = page.locator('[aria-disabled="true"]').filter({ has: page.getByRole("heading", { name, exact: true }) });
  await expect(unavailableCard).toContainText("Out of stock");
  await expect(page.getByRole("button", { name: /charge customer/i })).toBeDisabled();
});

test("receives two serials, sells the selected serial, and restocks it on refund", async ({ page, request }) => {
  test.setTimeout(100_000);
  page.setDefaultTimeout(20_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const name = `Serial item ${Date.now()}`;
  const { variantId } = await seedProduct(request, business, name, 0, "serial");
  const purchase = await request.post(`${BACKEND}/api/purchases`, { headers, data: {
    supplierId: null, purchaseDate: new Date().toISOString(), items: [{ variantId, quantity: 2, purchasePrice: 50 }],
  } });
  expect(purchase.status(), await purchase.text()).toBe(201);
  const { data: order } = await purchase.json();
  await injectSession(page.context(), business);
  await page.goto(`/receive-items/${order.id}`);
  await page.getByRole("button", { name: "Serials (0/2)" }).click();
  const serials = page.getByRole("dialog", { name: "Serial Numbers" });
  await serials.getByRole("textbox", { name: "Serial 1" }).fill("BROWSER-SERIAL-001");
  await serials.getByRole("textbox", { name: "Serial 2" }).fill("BROWSER-SERIAL-002");
  await serials.getByRole("button", { name: "Done" }).click();
  const receive = writeResponse(page, "/purchases/receive");
  await page.getByRole("button", { name: "Receive items and update stock" }).click();
  expect((await receive).status()).toBe(201);
  await expect(page).toHaveURL(/\/purchases-list$/);

  await setupRegister(page);
  await page.getByText(name, { exact: true }).first().click();
  const picker = page.getByRole("dialog", { name: "Select serial numbers" });
  await picker.getByRole("checkbox", { name: "BROWSER-SERIAL-002" }).check();
  await picker.getByRole("button", { name: "Confirm (1)" }).click();
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("100");
  const sold = writeResponse(page, "/sales");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  const sale = await sold;
  expect(sale.status(), await sale.text()).toBe(201);
  expect(sale.request().postDataJSON().items[0].serialNumbers).toEqual(["BROWSER-SERIAL-002"]);
  await expect(page.getByText("Sale Completed Successfully!")).toBeVisible();
  const available = await request.get(`${BACKEND}/api/variants/${variantId}/serials`, { headers });
  expect(available.ok()).toBe(true);
  expect(await available.json()).toEqual(["BROWSER-SERIAL-001"]);

  const { data: { sale: completed } } = await sale.json();
  await page.goto("/sales");
  await page.getByRole("textbox", { name: "Search sales" }).fill(completed.invoiceNumber);
  await page.getByRole("row").filter({ hasText: completed.invoiceNumber }).getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "Refund entire sale" }).click();
  await expect(page.getByRole("spinbutton", { name: /return quantity for/i })).toBeDisabled();
  await page.getByRole("combobox", { name: "Return reason" }).click();
  await page.getByRole("option", { name: "Customer changed their mind" }).click();
  await page.getByRole("combobox", { name: "Stock disposition" }).click();
  await page.getByRole("option", { name: /^Restock/ }).click();
  const refunded = writeResponse(page, `/sold_products/refunds_all/${completed.id}`);
  await page.getByRole("button", { name: "Record return" }).click();
  const refund = await refunded;
  expect(refund.ok(), await refund.text()).toBe(true);
  const restored = await request.get(`${BACKEND}/api/variants/${variantId}/serials`, { headers });
  expect(restored.ok()).toBe(true);
  expect(await restored.json()).toEqual(["BROWSER-SERIAL-001", "BROWSER-SERIAL-002"]);
});

test("receives dated batches and checks out against the earliest eligible expiry", async ({ page, request }) => {
  test.setTimeout(100_000);
  page.setDefaultTimeout(12_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const product = `Dated item ${Date.now()}`;
  const { variantId } = await seedProduct(request, business, product, 0, "batch");
  const purchase = await request.post(`${BACKEND}/api/purchases`, { headers, data: {
    supplierId: null, purchaseDate: new Date().toISOString(), items: [{ variantId, quantity: 3, purchasePrice: 50 }],
  } });
  expect(purchase.status(), await purchase.text()).toBe(201);
  const { data: order } = await purchase.json();
  await injectSession(page.context(), business);
  await page.goto(`/receive-items/${order.id}`);
  await page.getByRole("button", { name: "Batches (0)" }).click();
  const editor = page.getByRole("dialog", { name: "Batch Information" });
  for (const [batchNumber, offset] of [["EARLY-VALID", 40], ["LATER-VALID", 80], ["ALREADY-EXPIRED", -7]] as const) {
    const expiry = new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    await editor.getByRole("textbox", { name: "Batch Number" }).fill(batchNumber);
    await editor.getByRole("textbox", { name: "Expiry date" }).fill(expiry);
    await editor.getByRole("spinbutton", { name: "Batch quantity" }).fill("1");
    await editor.getByRole("button", { name: "Add batch" }).click();
    await expect(editor.getByRole("cell", { name: batchNumber, exact: true })).toBeVisible();
  }
  await editor.getByRole("button", { name: "Done" }).click();
  const received = writeResponse(page, "/purchases/receive");
  await page.getByRole("button", { name: "Receive items and update stock" }).click();
  expect((await received).status()).toBe(201);
  await expect(page).toHaveURL(/\/purchases-list$/);

  await setupRegister(page);
  await page.getByText(product, { exact: true }).first().click();
  await page.getByRole("button", { name: "Batch: FEFO" }).click();
  const selector = page.getByRole("dialog", { name: "Select batch" });
  await expect(selector.getByRole("checkbox")).toHaveCount(2);
  await expect(selector.getByText("EARLY-VALID", { exact: true })).toBeVisible();
  await expect(selector.getByText("LATER-VALID", { exact: true })).toBeVisible();
  await expect(selector.getByText("ALREADY-EXPIRED", { exact: true })).toHaveCount(0);
  await selector.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("100");
  const sale = writeResponse(page, "/sales");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  expect((await sale).status()).toBe(201);
  await expect(page.getByText("Sale Completed Successfully!")).toBeVisible();
  const available = await request.get(`${BACKEND}/api/variants/${variantId}/batches`, { headers });
  expect(available.ok()).toBe(true);
  const { data } = await available.json();
  expect(data.map((batch: { batchNumber: string }) => batch.batchNumber)).toEqual(["LATER-VALID"]);
});

test("records an even exchange and voids a separate sale from Sales", async ({ page, request }) => {
  test.setTimeout(100_000);
  page.setDefaultTimeout(12_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const original = `Exchange original ${Date.now()}`;
  const replacement = `Exchange replacement ${Date.now()}`;
  const first = await seedProduct(request, business, original, 3);
  const second = await seedProduct(request, business, replacement, 3);
  const sell = () => createSaleViaApi(request, business, {
    variantId: first.variantId, customerId: null, payments: [{ method: "cash", amount: 100 }],
  });
  async function stock(variantId: number) {
    const response = await request.get(`${BACKEND}/api/variant/${variantId}/sell-units`, { headers });
    expect(response.ok()).toBe(true);
    return (await response.json()).data.units.find((unit: { uomConversionId: number | null }) => unit.uomConversionId === null).availablePackages;
  }
  const { data } = await sell();
  await injectSession(page.context(), business);
  await page.goto("/sales");
  await page.getByRole("row").filter({ hasText: data.sale.invoiceNumber }).getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "Exchange items" }).click();
  const exchange = page.getByRole("dialog", { name: `Exchange — ${data.sale.invoiceNumber}` });
  await exchange.getByRole("checkbox", { name: new RegExp(original) }).check();
  await exchange.getByPlaceholder("Search products to add (name, SKU, barcode)…").fill(replacement);
  await exchange.getByRole("button", { name: new RegExp(replacement) }).click();
  const exchangeWrite = writeResponse(page, `/sales/${data.sale.id}/exchange`);
  await exchange.getByRole("button", { name: "Record exchange" }).click();
  const recorded = await exchangeWrite;
  expect(recorded.ok(), await recorded.text()).toBe(true);
  expect(Number((await recorded.json()).data.difference)).toBe(0);
  await expect(exchange).not.toBeVisible();
  expect(await stock(first.variantId)).toBe(3);
  expect(await stock(second.variantId)).toBe(2);

  const { data: toVoid } = await sell();
  await page.reload();
  await page.getByRole("row").filter({ hasText: toVoid.sale.invoiceNumber }).getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "Void sale" }).click();
  const voidDialog = page.getByRole("dialog", { name: "Void sale" });
  await voidDialog.getByRole("textbox", { name: "Reason (required)" }).fill("Duplicate training sale in the test business");
  const voidWrite = writeResponse(page, `/sales/${toVoid.sale.id}/cancel`);
  await voidDialog.getByRole("button", { name: "Void sale" }).click();
  const voided = await voidWrite;
  expect(voided.ok(), await voided.text()).toBe(true);
  await expect(page.getByText("Sale voided", { exact: true })).toBeVisible();
  expect(await stock(first.variantId)).toBe(3);
});

test("collects the cash difference on an unequal exchange", async ({ page, request }) => {
  test.setTimeout(75_000);
  const business = await seedBusiness(request);
  const original = await seedProduct(request, business, "Exchange original with difference", 3);
  await seedProduct(request, business, "Exchange upgrade", 3, "none", 155);
  const { data: { sale } } = await createSaleViaApi(request, business, {
    variantId: original.variantId, customerId: null, payments: [{ method: "cash", amount: 100 }],
  });
  await injectSession(page.context(), business);
  await page.goto("/sales");
  await page.getByRole("row").filter({ hasText: sale.invoiceNumber }).getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "Exchange items" }).click();
  const exchange = page.getByRole("dialog", { name: `Exchange — ${sale.invoiceNumber}` });
  await exchange.getByRole("checkbox", { name: /Exchange original with difference/ }).check();
  await exchange.getByPlaceholder("Search products to add (name, SKU, barcode)…").fill("Exchange upgrade");
  await exchange.getByRole("button", { name: /Exchange upgrade/ }).click();
  const amount = exchange.getByRole("spinbutton", { name: "Difference amount" });
  const record = exchange.getByRole("button", { name: "Record exchange" });
  await expect(amount).toHaveValue("55");
  await amount.fill("54");
  await expect(record).toBeDisabled();
  await amount.fill("55");
  const sent = writeResponse(page, `/sales/${sale.id}/exchange`);
  await record.click();
  const response = await sent;
  expect(response.ok(), await response.text()).toBe(true);
  expect(Number((await response.json()).data.difference)).toBe(55);
  expect(response.request().postDataJSON().additionalPayments).toMatchObject([{ method: "cash", amount: 55 }]);
  await expect(exchange).not.toBeVisible();
});
