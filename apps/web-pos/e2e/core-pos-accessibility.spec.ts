import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { authHeaders, BACKEND, createSaleViaApi, injectSession, seedBusiness, seedProduct } from "./helpers";

type NodeFinding = { target: string[]; html: string; failureSummary?: string };
type AxeFinding = { id: string; impact: string | null; nodes: NodeFinding[] };
type Finding = { id: string; impact: string | null; nodes: (Omit<NodeFinding, "failureSummary"> & { summary?: string })[] };
type Scan = { label: string; violations: Finding[]; incomplete: Finding[] };

async function keyboardWalk(page: Page, dialog: Locator) {
  const isInside = () => dialog.evaluate(async (element) => {
    // Base UI wraps Tab focus through a hidden sibling and redirects it
    // on the next frame. Never accept the guard itself as dialog focus.
    const active = document.activeElement;
    if (active?.matches('[data-base-ui-focus-guard][data-type="inside"]') &&
        (active === element.previousElementSibling || active === element.nextElementSibling)) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }
    return element.contains(document.activeElement);
  });
  await expect.poll(isInside, { timeout: 12000 }).toBe(true);
  const focused: string[] = [];
  for (const key of ["Tab", "Shift+Tab"]) {
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press(key);
      expect(await isInside(), `${key} must keep focus in the open dialog`).toBe(true);
      focused.push(await dialog.evaluate(() => {
        const field = document.activeElement as HTMLElement;
        return field.getAttribute("aria-label") ?? field.textContent?.trim().slice(0, 70) ?? field.tagName;
      }));
    }
  }
  expect(new Set(focused).size).toBeGreaterThan(1);
  return { focused, tree: await dialog.ariaSnapshot() };
}

test("audits contrast and accessible names on core routes and keyboard focus in dialogs", async ({ page, request }, testInfo) => {
  test.skip(process.env.E2E_CORE_POS_A11Y !== "1", "Opt in to accessibility scanning with axe-core installed");
  test.setTimeout(240_000);
  page.setDefaultTimeout(18_000);
  const workspaceRequire = createRequire(new URL("../../website/package.json", import.meta.url));
  const axePath = process.env.E2E_AXE_PATH ?? workspaceRequire.resolve("axe-core/axe.min.js");
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const productName = "Accessibility checkout item";
  const { productId, variantId } = await seedProduct(request, business, productName, 6);
  const serial = await seedProduct(request, business, "Accessibility serial item", 0, "serial");
  const { data: { sale } } = await createSaleViaApi(request, business, {
    variantId, customerId: null, payments: [{ method: "cash", amount: 100 }],
  });
  const purchase = await request.post(`${BACKEND}/api/purchases`, { headers, data: {
    supplierId: null, purchaseDate: new Date().toISOString(), items: [{ variantId: serial.variantId, quantity: 2, purchasePrice: 50 }],
  } });
  expect(purchase.status(), await purchase.text()).toBe(201);
  const { data: order } = await purchase.json();
  await injectSession(page.context(), business);

  const scans: Scan[] = [];
  const keyboard: Record<string, Awaited<ReturnType<typeof keyboardWalk>> & { returnFocus: boolean }> = {};
  async function scan(label: string) {
    if (!await page.evaluate(() => "axe" in window)) await page.addScriptTag({ path: axePath });
    const findings = await page.evaluate(async () => {
      const transitions = document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
      await Promise.allSettled(transitions.map((animation) => animation.finished));
      const axe = (window as unknown as { axe: { run: (options: unknown) => Promise<{ violations: AxeFinding[]; incomplete: AxeFinding[] }> } }).axe;
      const result = await axe.run({ runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] } });
      const compact = (rules: typeof result.violations) => rules.map(({ id, impact, nodes }) => ({
        id, impact, nodes: nodes.map(({ target, html, failureSummary }) => ({ target, html, summary: failureSummary })),
      }));
      return { violations: compact(result.violations), incomplete: compact(result.incomplete) };
    });
    scans.push({ label, ...findings });
  }

  async function checkDialog(label: string, trigger: Locator, dialog: Locator, namedControl: Locator) {
    // A disabled trigger cannot take focus. Pressing Enter too early
    // reactivates the previously focused product and adds a second unit.
    await expect(trigger).toBeEnabled();
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 15000 });
    await expect(namedControl).toBeVisible({ timeout: 15000 });
    await scan(label);
    const result = await keyboardWalk(page, dialog);
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(trigger).toBeFocused();
    keyboard[label] = { ...result, returnFocus: true };
  }

  const receivePath = `/receive-items/${order.id}`;
  const desktop = [
    ["Products", "/product", "Search products"],
    ["Add product", "/product/addproduct", "Add a product"],
    ["Edit product", `/product/${productId}/edit`, "Edit product"],
    ["Purchase creation", "/purchases", "New purchase order"],
    ["Receiving", receivePath, "Receive purchase items"],
    ["Purchase list", "/purchases-list", "Purchase orders"],
    ["Sales", "/sales", "Sales"],
    ["Checkout", "/", "Point of sale"],
  ] as const;
  const evidencePath = testInfo.outputPath("core-pos-accessibility.json");
  try {
    await page.setViewportSize({ width: 1366, height: 768 });
    for (const [label, path, accessibleName] of desktop) {
      await page.goto(path);
      // Terminal setup makes the underlying checkout inaccessible until the dialog closes.
      if (label === "Checkout") {
        const setup = page.getByRole("dialog", { name: "Set up this PC as your sales terminal?" });
        await Promise.all([page.waitForEvent("load"), setup.getByRole("button", { name: "Yes, set up this PC" }).click()]);
        await expect(page.getByRole("heading", { name: productName, exact: true })).toBeVisible({ timeout: 15000 });
      }
      if (label === "Products") await expect(page.getByRole("textbox", { name: accessibleName })).toBeVisible({ timeout: 20000 });
      else await expect(page.getByRole("heading", { name: accessibleName, exact: true })).toBeVisible({ timeout: 20000 });
      if (label === "Sales") await expect(page.getByRole("row").filter({ hasText: sale.invoiceNumber })).toBeVisible();
      if (label === "Purchase list") await expect(page.getByRole("row").filter({ hasText: order.purchaseOrderNumber })).toBeVisible();
      await scan(`${label}, desktop`);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByText(productName, { exact: true }).first().click();
    await expect(page.getByRole("spinbutton", { name: "Quantity", exact: true })).toHaveValue("1");
    const payment = page.getByRole("dialog", { name: "Payment", exact: true });
    await checkDialog("Payment, mobile", page.getByRole("button", { name: /charge customer/i }), payment, payment.getByRole("spinbutton", { name: "Cash Receive" }));

    await page.goto(receivePath);
    const serials = page.getByRole("dialog", { name: "Serial Numbers" });
    await checkDialog("Receiving serials, mobile", page.getByRole("button", { name: "Serials (0/2)" }), serials, serials.getByRole("textbox", { name: "Serial 1" }));
    const resolve = page.getByRole("dialog", { name: "Resolve outstanding quantity" });
    await checkDialog("Receiving resolution, mobile", page.getByRole("button", { name: "Resolve…" }), resolve, resolve.getByRole("radio", { name: /^Cancel outstanding/ }));

    await page.goto("/sales");
    await page.getByRole("row").filter({ hasText: sale.invoiceNumber }).getByRole("button", { name: "Details" }).click();
    const refund = page.getByRole("dialog").filter({ has: page.getByRole("combobox", { name: "Return reason" }) });
    await checkDialog("Sales refund, mobile", page.getByRole("button", { name: "Refund entire sale" }), refund, refund.getByRole("combobox", { name: "Return reason" }));

    await page.evaluate(() => localStorage.setItem("ezpos.theme", "dark"));
    await page.setViewportSize({ width: 1366, height: 768 });
    for (const [label, path, heading] of [["Sales", "/sales", "Sales"], ["Purchase list", "/purchases-list", "Purchase orders"], ["Checkout", "/", "Point of sale"]]) {
      await page.goto(path!);
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible({ timeout: 20000 });
      if (label === "Sales") await expect(page.getByRole("row").filter({ hasText: sale.invoiceNumber })).toBeVisible();
      if (label === "Purchase list") await expect(page.getByRole("row").filter({ hasText: order.purchaseOrderNumber })).toBeVisible();
      if (label === "Checkout") await expect(page.getByRole("heading", { name: productName, exact: true })).toBeVisible({ timeout: 15000 });
      await scan(`${label}, desktop dark`);
    }
    expect(scans).toHaveLength(15);
    const blocking = scans.flatMap(({ label, violations }) => violations
      .filter(({ impact }) => impact === "serious" || impact === "critical")
      .map(finding => ({ label, ...finding })));
    expect(blocking, "Serious or critical accessibility violations").toEqual([]);
  } finally {
    await writeFile(evidencePath, JSON.stringify({ scans, keyboard }, null, 2));
    await testInfo.attach("Contrast and keyboard evidence", { path: evidencePath, contentType: "application/json" });
  }
});
