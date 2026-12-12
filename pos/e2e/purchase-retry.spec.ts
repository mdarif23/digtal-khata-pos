import { expect, test, type Page } from "@playwright/test";
import { authHeaders, BACKEND, injectSession, seedBusiness, seedProduct } from "./helpers";

async function loseCommittedResponse(page: Page, path: string, submit: () => Promise<void>) {
  const url = `${BACKEND}/api${path}`;
  let committed: { request: unknown; response: unknown } | undefined;
  await page.route(url, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    // Forward the real write, then drop only the response to the browser.
    const result = await route.fetch();
    expect(result.status()).toBe(201);
    committed = { request: route.request().postDataJSON(), response: await result.json() };
    await route.abort("failed");
  });
  await submit();
  const retry = page.getByRole("button", { name: "Retry saved submission" });
  await expect(retry).toBeEnabled();
  expect(committed).toBeDefined();
  await page.unroute(url);

  await page.reload();
  await expect(retry).toBeEnabled();
  const response = page.waitForResponse((value) => value.url() === url && value.request().method() === "POST");
  await retry.click();
  const replay = await response;
  expect(replay.status()).toBe(201);
  expect(replay.request().postDataJSON()).toEqual(committed!.request);
  const body = await replay.json();
  expect(body).toEqual(committed!.response);
  await expect(page).toHaveURL(/\/purchases-list$/);
  return body;
}

test("recovers purchase creation and partial receiving after committed responses are lost", async ({ page, request }) => {
  test.setTimeout(90_000);
  const business = await seedBusiness(request);
  const product = `Purchase retry ${Date.now()}`;
  await seedProduct(request, business, product);
  await injectSession(page.context(), business);

  await page.goto("/purchases");
  await page.getByRole("button", { name: new RegExp(product) }).click();
  await page.getByRole("combobox", { name: "Purchase source" }).selectOption("walk_in");
  await page.getByRole("spinbutton", { name: `${product} quantity` }).fill("3");
  const { data: order } = await loseCommittedResponse(page, "/purchases", () =>
    page.getByRole("button", { name: "Create purchase order" }).click(),
  );

  const headers = authHeaders(business);
  const summary = await request.get(`${BACKEND}/api/purchases`, { headers });
  expect(summary.ok()).toBe(true);
  expect((await summary.json()).allPurchases.map((row: { id: number }) => row.id)).toEqual([order.id]);

  await page.goto(`/receive-items/${order.id}`);
  const quantity = page.getByRole("spinbutton", { name: `${product} receive quantity` });
  await expect(quantity).toHaveValue("3");
  await quantity.fill("1");
  await loseCommittedResponse(page, "/purchases/receive", () =>
    page.getByRole("button", { name: "Receive items and update stock" }).click(),
  );

  const detail = await request.get(`${BACKEND}/api/purchases/${order.id}`, { headers });
  expect(detail.ok()).toBe(true);
  const { items } = await detail.json();
  expect(Number(items[0].receivedQuantity)).toBe(1);
  expect(Number(items[0].availableStock)).toBe(11);
});
