import { expect, test } from "@playwright/test";
import {
  BACKEND, authHeaders, createCustomer, createSaleViaApi, injectSession, seedBusiness, seedProduct,
} from "./helpers";

test("customer intelligence shows scoped rankings and opens Customer 360 on desktop and mobile", async ({ page, request }, testInfo) => {
  const owner = await seedBusiness(request);
  const other = await seedBusiness(request);
  const customerName = "Customer 360 fixture";
  const customerId = await createCustomer(request, owner, customerName);
  const { variantId } = await seedProduct(request, owner, "Repeat item");
  await createSaleViaApi(request, owner, {
    variantId,
    customerId,
    payments: [{ method: "cash", amount: 100 }],
  });

  const unauthorized = await request.get(`${BACKEND}/api/customer-intelligence/profiles/${customerId}`, {
    headers: authHeaders(other),
  });
  expect(unauthorized.status()).toBe(404);

  await injectSession(page.context(), owner);
  await page.goto("/customer/intelligence", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Customer intelligence" })).toBeVisible({ timeout: 35_000 });
  await expect(page.getByText("1 customer matches the applied filters.")).toBeVisible({ timeout: 20_000 });
  await page.getByLabel("Minimum purchases").fill("2");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("0 customers match the applied filters.")).toBeVisible();
  await page.getByLabel("Minimum purchases").fill("1");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("1 customer matches the applied filters.")).toBeVisible();
  await testInfo.attach("desktop dashboard", { body: await page.screenshot(), contentType: "image/png" });
  await page.getByRole("link", { name: customerName }).click();
  await expect(page.getByRole("heading", { name: customerName })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "Buy again at this location" })).toBeVisible();
  await expect(page.getByText(/Bought in 1 recent purchase/)).toBeVisible();

  await page.getByRole("combobox", { name: "Preferred channel" }).selectOption("email");
  await page.getByRole("button", { name: "Save preferences" }).click();
  await expect(page.getByText("Marketing preferences saved.")).toBeVisible();
  await page.getByRole("combobox", { name: "Verified source" }).selectOption("website");
  await page.getByLabel("Evidence reference", { exact: true }).fill("Isolated acquisition test");
  await page.getByRole("button", { name: "Record acquisition source" }).click();
  await expect(page.getByText("Acquisition evidence recorded.")).toBeVisible();
  await page.getByRole("button", { name: "Show this customer's referral code" }).click();
  await expect(page.getByRole("status").filter({ hasText: /^[0-9a-f-]{36}$/ })).toBeVisible();
  await page.getByRole("textbox", { name: "Feedback", exact: true }).fill("Isolated service follow-up");
  await page.getByRole("button", { name: "Record feedback" }).click();
  await page.getByRole("button", { name: "Resolve feedback" }).click();
  await expect(page.getByRole("button", { name: "Reopen feedback" })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: customerName })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await testInfo.attach("mobile customer profile", { body: await page.screenshot(), contentType: "image/png" });
});
