import { expect, test, type Locator } from "@playwright/test";
import { authHeaders, BACKEND, createSaleViaApi, injectSession, seedBusiness, seedProduct } from "./helpers";

async function flatTextContrast(locator: Locator, pseudo?: string) {
  return locator.evaluate(async (element, pseudo) => {
    const transitions = document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
    await Promise.allSettled(transitions.map((animation) => animation.finished));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    function pixel(color: string) {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    }
    function luminance(rgb: number[]) {
      const coefficients = [0.2126, 0.7152, 0.0722];
      return coefficients.reduce((sum, coefficient, i) => {
        const channel = rgb[i]! / 255;
        return sum + coefficient * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
      }, 0);
    }
    const foreground = getComputedStyle(element, pseudo).color;
    const backgrounds: number[][] = [];
    for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (Number(style.opacity) !== 1 || style.backgroundImage !== "none") {
        throw new Error("Expected opaque text on a flat background");
      }
      const background = style.backgroundColor;
      const backgroundPixel = pixel(background);
      if (backgroundPixel[3] === 255) {
        const blend = (front: number[], back: number[]) => front.slice(0, 3).map((channel, i) =>
          (channel * front[3]! + back[i]! * (255 - front[3]!)) / 255);
        const visibleBackground = backgrounds.reverse().reduce((back, front) => blend(front, back), backgroundPixel);
        const levels = [luminance(blend(pixel(foreground), visibleBackground)), luminance(visibleBackground)];
        return { foreground, background, ratio: (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05) };
      }
      backgrounds.push(backgroundPixel);
    }
    throw new Error("Expected an opaque flat background");
  }, pseudo);
}

test("reviews purchase tab contrast and keyboard navigation outside dialogs", async ({ page, request }, testInfo) => {
  test.setTimeout(165_000);
  const business = await seedBusiness(request);
  const { variantId } = await seedProduct(request, business, "Keyboard audit item");
  const purchase = await request.post(`${BACKEND}/api/purchases`, {
    headers: authHeaders(business), data: {
      supplierId: null, purchaseDate: new Date().toISOString(), items: [{ variantId, quantity: 1, purchasePrice: 50 }],
    },
  });
  expect(purchase.status(), await purchase.text()).toBe(201);
  const { data: order } = await purchase.json();
  const serial = await seedProduct(request, business, "Keyboard audit serial item", 0, "serial");
  const serialPurchase = await request.post(`${BACKEND}/api/purchases`, {
    headers: authHeaders(business), data: {
      supplierId: null, purchaseDate: new Date().toISOString(), items: [{ variantId: serial.variantId, quantity: 2, purchasePrice: 50 }],
    },
  });
  expect(serialPurchase.status(), await serialPurchase.text()).toBe(201);
  const { data: serialOrder } = await serialPurchase.json();
  const { data: { sale } } = await createSaleViaApi(request, business, {
    variantId, customerId: null, payments: [{ method: "cash", amount: 100 }],
  });
  await injectSession(page.context(), business);

  await page.goto("/purchases-list");
  // Let the first authenticated render finish before reloading for the theme change.
  await expect(page.getByRole("textbox", { name: "Search purchase orders" })).toBeVisible({ timeout: 15_000 });
  const measurements = [];
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => localStorage.setItem("ezpos.theme", value), theme);
    await page.goto("/purchases-list");
    const search = page.getByRole("textbox", { name: "Search purchase orders" });
    await search.focus();
    await page.keyboard.type(order.purchaseOrderNumber);
    const row = page.getByRole("row").filter({ hasText: order.purchaseOrderNumber });
    await expect(row).toBeVisible({ timeout: 15_000 });
    const selected = page.getByRole("button", { name: /^All orders \d+/ });
    const ordered = page.getByRole("button", { name: /^Ordered \d+/ });
    await expect(selected).toHaveAttribute("aria-pressed", "true");
    for (const [label, control] of [["all", selected], ["ordered", ordered]] as const) {
      const contrast = await flatTextContrast(control.locator("span").last());
      measurements.push({ theme, label, ...contrast });
      expect(contrast.ratio).toBeGreaterThanOrEqual(4.5);
    }
    await ordered.press("Space");
    await expect(ordered).toHaveAttribute("aria-pressed", "true");
    await expect(row).toBeVisible();
    const dateSort = page.getByRole("button", { name: "Sort by Date" });
    await dateSort.press("Enter");
    await expect(dateSort.locator("xpath=..")).toHaveAttribute("aria-sort", "ascending");
    measurements.push({ theme, label: "sort indicator", ...await flatTextContrast(dateSort.locator("span")) });
  }

  await page.goto("/purchases");
  const modes = page.getByRole("group", { name: "Order discount type" });
  const fixed = modes.getByRole("button", { name: "Fixed amount" });
  const percentage = modes.getByRole("button", { name: "Percentage" });
  await fixed.focus();
  await page.keyboard.press("Tab");
  await expect(percentage).toBeFocused();
  await page.keyboard.press("Space");
  await expect(percentage).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Order discount", { exact: true })).toBeFocused();

  await page.goto("/product/addproduct");
  const create = page.getByRole("button", { name: "Create Product" });
  await page.getByRole("textbox", { name: "Product Description" }).fill("Keyboard validation check");
  await expect(create).toBeVisible({ timeout: 20_000 });
  await create.press("Enter");
  const name = page.getByRole("textbox", { name: "Product Name" });
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText(/product name is required/i)).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem("ezpos.theme", "light"));
  await page.goto(`/receive-items/${serialOrder.id}`);
  await page.getByRole("button", { name: "Resolve…" }).press("Enter");
  const resolution = page.getByRole("dialog", { name: "Resolve outstanding quantity" });
  const receiveDescription = resolution.getByText(/Keyboard audit serial item.*outstanding of/);
  const receiveLaterDescription = resolution.getByText("Another receiving session is expected for this line.");
  measurements.push({ theme: "light mobile", label: "receiving description", ...await flatTextContrast(receiveDescription) });
  measurements.push({ theme: "light mobile", label: "receiving option description", ...await flatTextContrast(receiveLaterDescription) });

  await page.goto("/sales");
  await page.getByRole("row").filter({ hasText: sale.invoiceNumber }).getByRole("button", { name: "Details" }).press("Enter");
  await page.getByRole("button", { name: "Refund entire sale" }).press("Enter");
  const refund = page.getByRole("dialog", { name: "Return items from sale" });
  const returnHeader = refund.getByRole("columnheader", { name: "Return qty" });
  const returnQuantity = refund.getByRole("spinbutton", { name: /return quantity for/i });
  const notes = refund.getByPlaceholder(/add details/i);
  measurements.push({ theme: "light mobile", label: "refund table heading", ...await flatTextContrast(returnHeader) });
  measurements.push({ theme: "light mobile", label: "refund quantity", ...await flatTextContrast(returnQuantity) });
  measurements.push({ theme: "light mobile", label: "refund notes placeholder", ...await flatTextContrast(notes, "::placeholder") });

  await testInfo.attach("Manual contrast measurements", { body: JSON.stringify(measurements, null, 2), contentType: "application/json" });
  for (const measurement of measurements) {
    expect.soft(measurement.ratio, `${measurement.label} in ${measurement.theme}`).toBeGreaterThanOrEqual(4.5);
  }
});
