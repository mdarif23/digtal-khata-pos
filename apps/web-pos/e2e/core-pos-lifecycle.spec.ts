import { readFile } from "node:fs/promises";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { authHeaders, BACKEND, createCustomer, createSaleViaApi, injectSession, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

function writeResponse(page: Page, path: string, method = "POST") {
  return page.waitForResponse((response) =>
    response.url() === `${BACKEND}/api${path}` && response.request().method() === method,
  );
}

// A bound register reserves whole units for disconnected sales. The public
// sell-unit count excludes that grant even after a return to physical stock.
function checkBoundStock(business: number, variant: number, onHand: number, reserved: number, available: number) {
  for (const id of [business, variant]) expect(Number.isSafeInteger(id) && id > 0).toBe(true);
  runE2ESql(`DO $$ BEGIN
    IF (SELECT sum(quantity) FROM inventory_stock WHERE business_id = ${business} AND variant_id = ${variant})
         IS DISTINCT FROM ${onHand}
      OR (SELECT sum(allocated_qty - consumed_qty) FROM offline_allocations
          WHERE business_id = ${business} AND variant_id = ${variant} AND status = 'active' AND expires_at > now())
         IS DISTINCT FROM ${reserved}
    THEN RAISE EXCEPTION 'Physical stock or offline grant does not reconcile'; END IF;
  END $$;`);
  expect(available).toBe(onHand - reserved);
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
  const baseUnit = (await products.json()).data.units.find((entry: { uomConversionId: number | null }) => entry.uomConversionId === null);
  checkBoundStock(business.businessId, variantId, 8, 2, baseUnit.availablePackages);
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
  const gallery = page.getByRole("combobox", { name: "Gallery", exact: true });
  await gallery.selectOption({ label: "All Finish · Gloss (0)" });
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#168471";
    ctx.fillRect(0, 0, 300, 150);
    return canvas.toDataURL().split(",")[1]!;
  });
  await page.getByLabel("Choose photos", { exact: true }).setInputFiles({
    name: "gloss.png", mimeType: "image/png", buffer: Buffer.from(png, "base64")
  });
  await expect(page.getByRole("button", {name:"Photo 1",exact:true})).toBeVisible();
  await page.getByText("Share gallery with variants").click();
  await page.getByRole("checkbox", {name:/Wide.*Matte|Matte.*Wide/}).check();
  await page.getByRole("button",{name:"Assign managed photos"}).click();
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
  await gallery.selectOption({label:"All Finish · Gloss (1)"});
  await expect(page.getByRole("button",{name:"Photo 1",exact:true})).toBeVisible();
  const response = await request.get(BACKEND + "/api/products", {headers});
  const catalog = await response.json();
  const savedProduct = (catalog.data ?? catalog).find((p: {id:number})=>p.id===productId);
  const links = savedProduct.variants.map((v:{imageUrl:string|null})=>v.imageUrl).filter(Boolean);
  expect(links).toHaveLength(3);
  expect(new Set(links).size).toBe(1);
  expect(links[0]).toMatch(/thumbnail$/);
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
  await expect(row).toContainText("per Browser box");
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
  const baseUnit = (await availability.json()).data.units.find((unit: { uomConversionId: number | null }) => unit.uomConversionId === null);
  checkBoundStock(business.businessId, variantId, 12, 6, baseUnit.availablePackages);
});

test("register shows its name and updates cash and refunds without a reload", async ({ page, request }) => {
  test.setTimeout(90_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const { variantId } = await seedProduct(request, business, "Drawer sale");
  const name = "Main counter";
  const created = await request.post(`${BACKEND}/api/registers`, { headers, data: { name } });
  expect(created.ok(), await created.text()).toBe(true);
  await injectSession(page.context(), business);
  await page.goto("/register");
  const selector = page.getByRole("combobox").filter({ hasText: "Choose a register" });
  await selector.click();
  await page.getByRole("option", { name }).click();
  await expect(page.getByRole("combobox").filter({ hasText: name })).toBeVisible();
  await page.getByLabel("Opening cash").fill("0");
  await page.getByRole("button", { name: "Open register", exact: true }).click();
  const drawer = page.getByText("Expected drawer cash", { exact: true }).locator("..");
  await expect(drawer).toBeVisible();
  const { data } = await createSaleViaApi(request, business, {
    variantId, customerId: null, payments: [{ method: "cash", amount: 100 }],
  });
  await expect(drawer).toContainText("100", { timeout: 22_000 });
  const refund = await request.post(`${BACKEND}/api/sold_products/refunds_all/${data.sale.id}`, {
    headers, data: { reason: "customer_request", disposition: "restock", refundMethod: "original_tenders" },
  });
  expect(refund.ok(), await refund.text()).toBe(true);
  await expect(page.getByText("cash_refund", { exact: true })).toBeVisible({ timeout: 22_000 });
  await expect(drawer).not.toContainText("100");
  await expect(drawer).toContainText("0");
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

  // The API persisted the payment session, but the response never reached
  // this browser. A fresh page must find and resume the same session.
  const openDue = async () => {
    await page.goto("/sales");
    await page.getByRole("textbox", { name: "Search sales" }).fill(data.sale.invoiceNumber);
    await page.getByRole("row").filter({ hasText: data.sale.invoiceNumber }).getByRole("button", { name: "Details" }).click();
    await page.getByRole("button", { name: "Collect due via QR / Card" }).click();
  };
  await openDue();
  let starts = 0;
  await page.route(`**/api/sales/${data.sale.id}/payment-intents`, async route => {
    if (route.request().method() !== "POST") return route.continue();
    starts++;
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    await route.abort("failed");
  });
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByText("Check payment status before starting another collection.")).toBeVisible();
  await openDue();
  await page.getByRole("button", { name: "Check payment status" }).click();
  await page.getByRole("button", { name: "Resume payment" }).click();
  await expect(page.getByText("Payment verified and recorded against the sale.")).toBeVisible();
  await page.reload();
  await expect(page.getByText("This payment was already recorded.")).toBeVisible();
  expect(starts).toBe(1);
  const paid = await request.get(`${BACKEND}/api/sales/${data.sale.id}/receipt`, { headers: authHeaders(business) });
  expect(Number((await paid.json()).dueAmount)).toBe(0);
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

async function sellSerials(page: Page, request: APIRequestContext, both: boolean) {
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
  if (both) await picker.getByRole("checkbox", { name: "BROWSER-SERIAL-001" }).check();
  await picker.getByRole("button", { name: both ? "Confirm (2)" : "Confirm (1)" }).click();
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill(both ? "200" : "100");
  const sold = writeResponse(page, "/sales");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  const sale = await sold;
  expect(sale.status(), await sale.text()).toBe(201);
  expect(sale.request().postDataJSON().items[0].serialNumbers.sort()).toEqual(both ? ["BROWSER-SERIAL-001", "BROWSER-SERIAL-002"] : ["BROWSER-SERIAL-002"]);
  await expect(page.getByText("Sale Completed Successfully!")).toBeVisible();
  const available = await request.get(`${BACKEND}/api/variants/${variantId}/serials`, { headers });
  expect(available.ok()).toBe(true);
  expect(await available.json()).toEqual(both ? [] : ["BROWSER-SERIAL-001"]);

  const { data: { sale: completed } } = await sale.json();
  return { completed, headers, variantId };
}

async function refundSerial(page: Page, completed: { id: number; invoiceNumber: string }, firstOfTwo = false) {
  await page.goto("/sales");
  await page.getByRole("textbox", { name: "Search sales" }).fill(completed.invoiceNumber);
  await page.getByRole("row").filter({ hasText: completed.invoiceNumber }).getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "Refund entire sale" }).click();
  await expect(page.getByRole("spinbutton", { name: /return quantity for/i })).toBeDisabled();
  if (firstOfTwo) await page.getByRole("checkbox", { name: "BROWSER-SERIAL-002" }).uncheck();
  await expect(page.getByRole("spinbutton", { name: /return quantity for/i })).toHaveValue("1");
  await page.getByRole("combobox", { name: "Return reason" }).click();
  await page.getByRole("option", { name: "Customer changed their mind" }).click();
  await page.getByRole("combobox", { name: "Stock disposition" }).click();
  await page.getByRole("option", { name: /^Restock/ }).click();
  const refunded = writeResponse(page, `/sold_products/refunds_all/${completed.id}`);
  await page.getByRole("button", { name: "Record return" }).click();
  const refund = await refunded;
  expect(refund.ok(), await refund.text()).toBe(true);
}

test("returns two serials from one sale in separate refunds", async ({ page, request }) => {
  const { completed, headers, variantId } = await sellSerials(page, request, true);
  await refundSerial(page, completed, true);
  const first = await request.get(`${BACKEND}/api/variants/${variantId}/serials`, { headers });
  expect(await first.json()).toEqual(["BROWSER-SERIAL-001"]);
  await refundSerial(page, completed);
  const restored = await request.get(`${BACKEND}/api/variants/${variantId}/serials`, { headers });
  expect(restored.ok()).toBe(true);
  expect(await restored.json()).toEqual(["BROWSER-SERIAL-001", "BROWSER-SERIAL-002"]);
});

test("receives two serials, sells the selected serial, and restocks it on refund", async ({ page, request }) => {
  const { completed, headers, variantId } = await sellSerials(page, request, false);
  await refundSerial(page, completed);
  const restored = await request.get(`${BACKEND}/api/variants/${variantId}/serials`, { headers });
  expect(restored.ok()).toBe(true);
  expect(await restored.json()).toEqual(["BROWSER-SERIAL-001", "BROWSER-SERIAL-002"]);
  const batches = await request.get(`${BACKEND}/api/reports/inventory/batches`, { headers });
  const layer = (await batches.json()).data.data.find((row: { variantId: number }) => row.variantId === variantId);
  await page.goto("/reports?tab=batch-expiry&batchId="+layer.id);
  const quality = page.getByRole("dialog",{name:"Batch "+layer.batchNumber});
  await quality.getByLabel("Batch action").selectOption("quarantine");
  await quality.getByLabel("Serial number").fill("BROWSER-SERIAL-001");
  await quality.getByLabel("Reason", {exact:true}).fill("Inspect returned unit");
  await quality.getByRole("button",{name:"Quarantine units"}).click();
  await expect(quality.getByText("Quarantined · 1 unit",{exact:true})).toBeVisible();
  const checked = await request.get(`${BACKEND}/api/variants/${variantId}/serials`, { headers });
  expect(await checked.json()).toEqual(["BROWSER-SERIAL-002"]);
  await quality.getByLabel("Batch action").selectOption("dispose");
  await quality.getByLabel("Quarantine case").selectOption({index:1});
  await quality.getByLabel("Serial number").fill("BROWSER-SERIAL-001");
  await quality.getByLabel("Reason", {exact:true}).fill("Approved disposal of damaged return");
  await quality.getByRole("button",{name:"Record approved disposal"}).click();
  await expect(quality.getByText("Disposed · -1 unit",{exact:true})).toBeVisible();
  await expect(quality.getByText("BROWSER-SERIAL-001 · Approved disposal of damaged return")).toBeVisible();
  const remaining = await request.get(`${BACKEND}/api/variants/${variantId}/serials`,{headers});
  expect(await remaining.json()).toEqual(["BROWSER-SERIAL-002"]);
});

test("receives dated batches and checks out against the earliest eligible expiry", async ({ page, request }, testInfo) => {
  test.setTimeout(150_000);
  page.setDefaultTimeout(15_000);
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const product = `Dated item ${Date.now()}`;
  const { variantId } = await seedProduct(request, business, product, 0, "batch");
  const supplierSetup = await request.post(`${BACKEND}/api/contacts/supplier`, {
    headers, data: { supplierName: "Expiry supplier", phone: "+8801711000000", email: null, address: null },
  });
  expect(supplierSetup.status()).toBe(201);
  const supplierId = (await supplierSetup.json()).data.supplierId;
  const purchase = await request.post(`${BACKEND}/api/purchases`, { headers, data: {
    supplierId, purchaseDate: new Date().toISOString(), items: [{ variantId, quantity: 3, purchasePrice: 50 }],
  } });
  expect(purchase.status(), await purchase.text()).toBe(201);
  const { data: order } = await purchase.json();
  await injectSession(page.context(), business);
  await page.goto(`/receive-items/${order.id}`);
  await page.getByRole("button", { name: "Batches (0)" }).click();
  const editor = page.getByRole("dialog", { name: "Batch Information" });
  for (const [batchNumber, offset] of [["EARLY-VALID", 40], ["LATER-VALID", 55], ["ALREADY-EXPIRED", 10]] as const) {
    const expiry = new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    if (batchNumber === "EARLY-VALID") {
      const scanner = editor.getByPlaceholder("Scan a GS1 label or paste and press Enter");
      await scanner.pressSequentially("]C1010951234567890117"+expiry.slice(2).replaceAll("-","")+"10"+batchNumber);
      await scanner.press("Enter");
      await expect(editor.getByRole("textbox",{name:"Batch Number"})).toHaveValue(batchNumber);
      await expect(editor.getByRole("textbox",{name:"Expiry date"})).toHaveValue(expiry);
    } else {
      await editor.getByRole("textbox", { name: "Batch Number" }).fill(batchNumber);
      await editor.getByRole("textbox", { name: "Expiry date" }).fill(expiry);
    }
    await editor.getByRole("spinbutton", { name: "Batch quantity" }).fill("1");
    if (batchNumber === "LATER-VALID") {
      await editor.getByText("Manufacturer lot (optional)", { exact: true }).click();
      await editor.getByRole("textbox", { name: "Manufacturer", exact: true }).fill("Test Manufacturer");
      await editor.getByRole("textbox", { name: "Manufacturer lot number" }).fill("PRINTED-42");
    }
    await editor.getByRole("button", { name: "Add batch" }).click();
    await expect(editor.getByRole("cell", { name: batchNumber, exact: true })).toBeVisible();
  }
  await editor.getByRole("button", { name: "Done" }).click();
  const received = writeResponse(page, "/purchases/receive");
  await page.getByRole("button", { name: "Receive items and update stock" }).click();
  expect((await received).status()).toBe(201);
  await expect(page).toHaveURL(/\/purchases-list$/);

  // Simulate the passage of time after a successful receipt in the isolated fixture.
  runE2ESql(`UPDATE inventory_batches SET expiry_date = CURRENT_DATE - 7
    WHERE business_id = ${business.businessId} AND variant_id = ${variantId} AND batch_number = 'ALREADY-EXPIRED';`);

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

  await page.goto("/reports?tab=batch-expiry");
  await expect(page.getByRole("heading", { name: "Batch & Expiry Tracking" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("cell", { name: "ALREADY-EXPIRED", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: /LATER-VALID.*PRINTED-42/ })).toBeVisible();
  await expect(page.getByRole("cell", { name: "EARLY-VALID", exact: true })).toHaveCount(0);
  await expect(page.getByRole("article").filter({ hasText: "Expired Lots" })).toContainText("1");
  await expect(page.getByRole("button", { name: "Export page CSV" })).toBeEnabled();
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await page.screenshot({ path: testInfo.outputPath("batch-expiry-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: testInfo.outputPath("batch-expiry-mobile.png"), fullPage: true });
  }

  await page.getByRole("button", { name: "Expiry policies" }).click();
  const policy = page.getByRole("dialog", { name: "Expiry policies" });
  await policy.getByLabel("Minimum days at receiving").fill("60");
  await policy.getByRole("button", { name: "Save policy" }).click();
  await expect(policy.getByRole("status")).toHaveText("Expiry policy saved.");
  const storedPolicy = await request.get(`${BACKEND}/api/inventory/expiry-policy`, { headers });
  expect(storedPolicy.ok()).toBe(true);
  expect((await storedPolicy.json()).data.minReceiveDays).toBe(60);
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await policy.screenshot({ path: testInfo.outputPath("expiry-policy-mobile.png") });
  }
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "LATER-VALID", exact: true }).click();
  const trace = page.getByRole("dialog", { name: "Batch LATER-VALID" });
  await expect(trace.getByRole("heading", { name: "Recorded history" })).toBeVisible();
  await expect(trace.getByText("Received · 1 unit", { exact: true })).toBeVisible();
  await trace.getByLabel("Batch action").selectOption("quarantine");
  await trace.getByLabel("Quantity in base units").fill("1");
  await trace.getByLabel("Reason").fill("Inspect damaged packaging");
  await trace.getByRole("button", { name: "Quarantine units" }).click();
  await expect(trace.getByRole("status")).toHaveText("Batch action recorded.");
  await expect(trace.getByText("Quarantined · 1 unit", { exact: true })).toBeVisible();
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await trace.screenshot({ path: testInfo.outputPath("batch-quality-mobile.png") });
  }
  await trace.getByRole("button",{name:"Supplier claims"}).click();
  await trace.getByLabel("Record an action").selectOption("claim");
  await expect(trace.getByLabel("Claim units")).toHaveValue("1");
  await expect(trace.getByLabel("Reason or evidence")).toHaveValue("Quality hold");
  await trace.getByLabel("Return deadline").fill("2026-01-01");
  await trace.getByLabel("Reason or evidence").fill("Contractual supplier return window");
  await trace.getByRole("button",{name:"Record review"}).click();
  await expect(trace.getByText(/Overdue since/)).toBeVisible();
  await trace.getByLabel("Batch action").selectOption("recall");
  await trace.getByLabel("Reason",{exact:true}).fill("Manufacturer recall");
  await trace.getByRole("button",{name:"Activate lot recall"}).click();
  await expect(trace.getByText("Manufacturer lot recalled")).toBeVisible();
  await expect(trace.getByText(/Active recall/)).toBeVisible();
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await trace.screenshot({path:testInfo.outputPath("recall-claim.png")});
  }
  // Replay a separate SKU's completed sales so the same screen exercises a measurable forecast.
  const forecast = await seedProduct(request, business, "Forecast example", 0, "batch");
  const tenant = business.businessId;
  const branch = business.locationId;
  const sku = forecast.variantId;
  if (!branch) throw new Error("Forecast example requires the default location");
  runE2ESql(`BEGIN;
    INSERT INTO inventory_stock (business_id,variant_id,location_id,quantity) VALUES (${tenant},${sku},${branch},200)
      ON CONFLICT (business_id,variant_id,location_id) DO UPDATE SET quantity=200;
    INSERT INTO inventory_batches (business_id,variant_id,location_id,quantity_received,quantity_remaining,purchase_price,batch_number,expiry_date)
      SELECT id,${sku},${branch},440,200,60,'FORECAST-10',(now() AT TIME ZONE timezone)::date+10 FROM businesses WHERE id=${tenant};
    WITH maker AS (
      INSERT INTO inventory_manufacturer_lots (business_id,variant_id,manufacturer,lot_number)
        VALUES (${tenant},${sku},'Sample maker','LOT-100') RETURNING id
    ) UPDATE inventory_batches SET manufacturer_lot_id=maker.id FROM maker
      WHERE business_id=${tenant} AND variant_id=${sku} AND batch_number='FORECAST-10';
    INSERT INTO inventory_movements (business_id,variant_id,location_id,quantity,movement_type,reference_type,created_at)
      VALUES (${tenant},${sku},${branch},440,'adjustment','product_opening',now()-interval '45 days');
    WITH transactions AS (
      -- The default invoice sequence can overlap the real checkout's business sequence.
      INSERT INTO sales (business_id,location_id,invoice_number,status,channel,created_at)
        SELECT ${tenant},${branch},'E2E-FORECAST-' || n,'completed','pos',now()-n*interval '1 day'
        FROM generate_series(1,30) n RETURNING id,created_at
    ), lines AS (
      INSERT INTO sale_items (business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
        SELECT ${tenant},id,${sku},8,100,60,800 FROM transactions
    )
    INSERT INTO inventory_movements (business_id,variant_id,location_id,quantity,movement_type,reference_type,reference_id,created_at)
      SELECT ${tenant},${sku},${branch},8,'sale','sale',id,created_at AT TIME ZONE 'UTC' FROM transactions;
    COMMIT;`);
  await page.goto("/inventory-health?view=insights&insight=expiry&expiryDays=60");
  const measured = page.getByRole("article", { name: "FORECAST-10" });
  await expect(measured).toContainText("High risk · 62/100");
  await expect(measured).toContainText("7,200");
  const held = page.getByRole("article", { name: "LATER-VALID" });
  await expect(held.getByText("Recalled", { exact: true })).toBeVisible();
  await expect(held).toContainText("Quarantined 1");
  await expect(page.getByRole("article", { name: "ALREADY-EXPIRED" })).toContainText("Keep out of sale");
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await page.screenshot({ path: testInfo.outputPath("expiry-risk-mobile.png"), fullPage: true });
    await page.setViewportSize({ width: 1366, height: 850 });
    await measured.screenshot({ path: testInfo.outputPath("expiry-risk-example.png") });
  }
  await measured.getByRole("button", { name: "FORECAST-10", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Batch FORECAST-10" });
  await panel.getByText("Batch offers and recovery").click();
  await expect(panel.getByLabel("Offer price")).toHaveValue("90");
  await panel.getByLabel("Offer reason").fill("Ten days to expiry");
  await panel.getByRole("button", { name: "Propose offer" }).click();
  await panel.getByRole("button", { name: "Approve offer" }).click();
  await expect(panel.getByRole("button", { name: "Cancel offer" })).toBeVisible();
  const enableScan = await request.put(`${BACKEND}/api/inventory/expiry-policy`, { headers, data: {
    requireExpiry: true, minReceiveDays: 60, minSaleDays: 0, requireExactBatch: true,
  }});
  expect(enableScan.ok(),await enableScan.text()).toBeTruthy();
  const labels = await request.get(`${BACKEND}/api/reports/inventory/batches?search=FORECAST-10`,{headers});
  const [label] = (await labels.json()).data.data;
  expect(label.scanCode).toBeTruthy();
  await page.goto("/");
  await page.getByText("Forecast example", { exact: true }).first().click();
  await page.getByRole("button", { name: "Batch: FEFO" }).click();
  await expect(selector.getByRole("checkbox")).toBeDisabled();
  const scanner = selector.getByLabel("Scan batch label");
  await scanner.pressSequentially("EZB:"+label.id+":"+"-".repeat(36));
  await scanner.press("Enter");
  await expect(selector.getByText("No available batch matches this label.")).toBeVisible();
  for (let scan = 0; scan < 2; scan++) {
    await scanner.pressSequentially("EZB:"+label.id+":"+label.scanCode);
    await scanner.press("Enter");
    await expect(scanner).toHaveAttribute("aria-invalid","false");
  }
  const offer = selector.getByRole("button", { name: /Use offer at.*90/ });
  await expect(offer).toBeVisible();
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await selector.screenshot({ path: testInfo.outputPath("batch-offer.png") });
  }
  // The regular-price quote can still be in flight when a scanner is fast.
  const priced = page.waitForResponse(response => {
    if (response.url() !== `${BACKEND}/api/sales/quote` || response.request().method() !== "POST") return false;
    const line = response.request().postDataJSON().items[0];
    return line.batchId === label.id && line.markdownId != null;
  });
  await offer.click();
  await expect(page.getByRole("button", { name: /Offer.*FORECAST-10/ })).toBeVisible();
  expect((await (await priced).json()).data.finalTotal).toBe(90);
  await page.getByRole("button", { name: /charge customer/i }).click();
  await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("90");
  const markedSale = writeResponse(page, "/sales");
  await page.getByRole("button", { name: "Confirm Payment" }).click();
  expect((await markedSale).status()).toBe(201);
  await page.goto("/reports?tab=batch-expiry");
  await page.getByRole("button", { name: "FORECAST-10", exact: true }).click();
  await panel.getByText("Batch offers and recovery").click();
  await expect(panel.getByText(/1 sold.*Net sales.*90.*Gross profit.*30/)).toBeVisible();
  await panel.getByText("Estimate avoided loss").click();
  await panel.getByRole("slider").press("End");
  await expect(panel.getByText(/Estimated write-off avoided.*60.*Net benefit after discount.*90/)).toBeVisible();
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await panel.getByText("Estimate avoided loss").locator("..").screenshot({ path: testInfo.outputPath("batch-recovery.png") });
  }
  await page.keyboard.press("Escape");
  const batchView = page.getByLabel("Batch view", { exact: true });
  await page.getByRole("button",{name:"Recovery and claims"}).click();
  const recovery = page.getByRole("region",{name:"Recovery and claims"});
  await expect(recovery.getByRole("row").filter({hasText:"90.00"})).toContainText("30.00");
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await recovery.screenshot({path:testInfo.outputPath("recovery-trends.png")});
  }
  await batchView.selectOption("history");
  await expect(page.getByRole("button", { name: "EARLY-VALID", exact: true })).toBeVisible();
  await batchView.selectOption("expired");
  await expect(page.getByRole("button", { name: "ALREADY-EXPIRED", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Expiry calendar" }).click();
  const calendar = page.getByRole("region", { name: "Expiry calendar" });
  await calendar.getByRole("button", { name: "Timeline" }).click();
  const day = calendar.getByRole("button", { name: /199 units/ });
  await expect(day).toBeVisible();
  await day.click();
  await expect(page.getByRole("button", { name: "FORECAST-10", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "ALREADY-EXPIRED", exact: true })).toHaveCount(0);
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await calendar.screenshot({ path: testInfo.outputPath("expiry-calendar.png") });
  }
  await page.getByRole("checkbox", { name: "Select FORECAST-10" }).check();
  await page.getByRole("button", { name: "Review 1 selected" }).click();
  await page.evaluate(() => {
    const original = window.print;
    window.print = () => {
      const labels = document.querySelector("#batch-labels");
      if (labels?.textContent?.includes("FORECAST-10") && labels.querySelectorAll("svg rect").length > 10)
        document.body.dataset.printChecked = "yes";
      window.print = original;
    };
  });
  await page.getByRole("button",{name:"Print batch labels"}).click();
  await expect(page.locator("body")).toHaveAttribute("data-print-checked","yes");
  await expect(page.locator("#batch-labels")).toHaveCount(0);
  const csv = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export selected CSV" }).click();
  expect((await csv).suggestedFilename()).toContain("batch-expiry-report");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await page.getByRole("button", { name: "Reset filters" }).click();
  await expect(page.getByRole("button", { name: "ALREADY-EXPIRED", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Restore view" }).click();
  await expect(page.getByRole("button", { name: "ALREADY-EXPIRED", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "FORECAST-10", exact: true }).click();
  await panel.getByLabel("Batch action").selectOption("recall");
  await panel.getByLabel("Reason",{exact:true}).fill("Recall exercise");
  await panel.getByRole("button",{name:"Activate lot recall"}).click();
  await panel.getByRole("button",{name:"Recall follow-up"}).click();
  await panel.getByText(/Prepare recall notice for/).click();
  const draft = panel.getByRole("textbox",{name:/Recall notice for/});
  await expect(draft).toHaveValue(/Sample maker Forecast example, lot LOT-100/);
  if (process.env.E2E_BATCH_REPORT_SCREENSHOTS === "1") {
    await draft.locator("..").screenshot({path:testInfo.outputPath("recall-draft.png")});
  }
  await expect(panel.getByText(/1 invoice unresolved/)).toBeVisible();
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
