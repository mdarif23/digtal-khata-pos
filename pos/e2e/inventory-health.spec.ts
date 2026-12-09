import { expect, test } from "@playwright/test";
import { injectSession, seedBusiness, seedProduct } from "./helpers";

test("Inventory Health worklist remains usable on a narrow screen", async ({ page, request }) => {
  const business = await seedBusiness(request);
  const name = "Inventory Review Notebook";
  await seedProduct(request, business, name);
  await injectSession(page.context(), business);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/inventory-health?view=stock");
  const worklist = page.getByRole("region", { name: "Scrollable stock worklist" });
  await expect(worklist.getByRole("table")).toBeVisible();
  await worklist.focus();
  await expect(worklist).toBeFocused();
  const search = page.getByRole("searchbox", { name: "Search stock" });
  await search.fill(name);
  await search.press("Enter");
  await worklist.getByRole("link", { name: new RegExp(name) }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await page.getByRole("link", { name: "Back to stock worklist" }).click();
  await expect(search).toHaveValue(name);
  await expect(worklist.getByRole("link", { name: new RegExp(name) })).toBeVisible();
});

test("Inventory Health settings and empty history are clear on desktop", async ({ page, request }) => {
  const business = await seedBusiness(request);
  await injectSession(page.context(), business);
  await page.setViewportSize({ width: 1366, height: 850 });
  await page.goto("/inventory-health?view=alerts");
  await expect(page.getByText("No active alerts for this scope.")).toBeVisible();
  await page.getByRole("checkbox", { name: "Upcoming expiry", exact: true }).check();
  await page.getByRole("button", { name: "Save alert settings" }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();
  await page.getByRole("link", { name: "Trends" }).click();
  await expect(page.getByText("No measured values", { exact: false })).toBeVisible();
});
