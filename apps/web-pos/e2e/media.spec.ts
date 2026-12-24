import { runE2ESql } from "./global-setup";
import { test, expect } from "@playwright/test";
import {
  seedBusiness,
  seedProduct,
  injectSession,
  authHeaders,
  BACKEND,
} from "./helpers";
test("Product media", async ({ page, request }) => {
  test.setTimeout(100000);
  const business = await seedBusiness(request);
  const { productId } = await seedProduct(
    request,
    business,
    "Classic cotton shirt",
  );
  await injectSession(page.context(), business);
  await page.goto("/product/" + productId + "/edit");
  await expect(
    page.getByRole("heading", { name: "Edit product", exact: true }),
  ).toBeVisible({ timeout: 25000 });
  await expect(
    page.getByText("More Information", { exact: true }),
  ).toBeVisible();
  const images = await page.evaluate(() =>
    Array.from({ length: 6 }, (_, i) => {
      const canvas = document.createElement("canvas");
      canvas.width = 600;
      canvas.height = 480;
      const c = canvas.getContext("2d")!;
      c.fillStyle = "#f1f3f6";
      c.fillRect(0, 0, 600, 480);
      c.fillStyle = [
        "#24344d",
        "#42716c",
        "#bc7845",
        "#862d41",
        "#575569",
        "#acc2df",
      ][i];
      c.beginPath();
      for (const [x, y] of [
        [230, 50],
        [150, 80],
        [75, 185],
        [154, 235],
        [190, 180],
        [190, 425],
        [410, 425],
        [410, 180],
        [446, 235],
        [525, 185],
        [450, 80],
        [370, 50],
        [340, 82],
        [260, 82],
      ])
        c.lineTo(x, y);
      c.fill();
      return canvas.toDataURL().split(",")[1];
    }),
  );
  const picker = page.getByLabel("Choose photos", { exact: true });
  await expect(picker).toBeEnabled();
  await picker.setInputFiles({
    name: "bad.png",
    mimeType: "image/png",
    buffer: Buffer.from("invalid"),
  });
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await page
    .locator("fieldset")
    .filter({ has: picker })
    .getByRole("button", { name: "Cancel", exact: true })
    .last()
    .click();
  await picker.setInputFiles(
    images.map((data, i) => ({
      name: "Shirt " + i + ".png",
      mimeType: "image/png",
      buffer: Buffer.from(data, "base64"),
    })),
  );
  const photo = (n: number) =>
    page.getByRole("button", { name: "Photo " + n, exact: true });
  await expect(photo(6)).toBeVisible({ timeout: 15000 });
  await photo(3).click();
  await page.getByRole("button", { name: "Make primary" }).click();
  await page.getByRole("button", { name: "Move earlier" }).click();
  await page.getByText("Description & visibility").click();
  await page.getByLabel("Alt text").fill("Ochre cotton shirt");
  await page.screenshot({ path: "../docs/media-after.png", fullPage: true });
  const save = page.waitForResponse(
    (r) =>
      r.url().endsWith("/product/" + productId) &&
      r.request().method() === "PUT",
  );
  await page
    .getByRole("button", { name: "Update Product", exact: true })
    .click();
  const response = await save;
  expect(response.ok(), await response.text()).toBeTruthy();
  await page.waitForURL("**/product");
  await page.goto("/product/" + productId + "/edit");
  await expect(photo(6)).toBeVisible();
  const get = async () =>
    (
      await request.get(BACKEND + "/api/product/" + productId, {
        headers: authHeaders(business),
      })
    ).json();
  const draft = await get();
  expect(draft.gallery.items[1]).toMatchObject({
    alt: "Ochre cotton shirt",
    primary: true,
  });
  const id = draft.gallery.items[1].id;
  const url = BACKEND + "/api/media/file/" + id + "/thumbnail";
  expect(
    (await request.get(url, { headers: authHeaders(business) })).status(),
  ).toBe(200);
  expect((await request.get(url.replace("/file/", "/public/"))).status()).toBe(
    404,
  );
  const other = await seedBusiness(request);
  expect(
    (await request.get(url, { headers: authHeaders(other) })).status(),
  ).toBe(404);
  const remove = (b: typeof other) =>
    request.post(BACKEND + "/api/media/remove", {
      headers: authHeaders(b),
      data: { ids: [id] },
    });
  expect((await remove(other)).status()).toBe(404);
  expect((await remove(business)).status()).toBe(409);
  const copy = await seedProduct(request, business, "Second shirt");
  const headersForOwner = authHeaders(business);
  const bytes = Buffer.from(images[2], "base64");
  const presign = await request.post(
    BACKEND + "/api/products/" + copy.productId + "/images/presign",
    {
      headers: headersForOwner,
      data: { contentType: "image/png", sizeBytes: bytes.length },
    },
  );
  expect(presign.ok(), await presign.text()).toBeTruthy();
  const { objectKey, uploadUrl } = (await presign.json()).data;
  expect(new URL(uploadUrl).origin).toBe(new URL(BACKEND).origin);
  const uploaded = await request.put(uploadUrl, {
    maxRedirects: 0,
    headers: { "Content-Type": "image/png" },
    data: bytes,
  });
  expect(uploaded.status(), await uploaded.text()).toBe(204);
  const registered = await request.post(
    BACKEND + "/api/products/" + copy.productId + "/images",
    { headers: headersForOwner, data: { objectKey, contentType: "image/png" } },
  );
  expect(registered.ok(), await registered.text()).toBeTruthy();
  const row = (await registered.json()).data;
  expect(row.assetId).toBe(id);
  expect(
    (
      await request.delete(
        BACKEND + "/api/products/" + copy.productId + "/images/" + row.id,
        { headers: headersForOwner },
      )
    ).ok(),
  ).toBeTruthy();
  expect((await remove(business)).status()).toBe(409);
  const editor = page.getByRole("button", { name: "Edit", exact: true });
  await editor.click();
  await page.getByLabel("Crop preset").selectOption("1");
  await page.getByRole("button", { name: "Rotate" }).click();
  const copied = page.waitForResponse(
    (r) =>
      r.url().includes("/api/media/upload") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save as copy" }).click();
  const edited = (await (await copied).json()).id;
  expect(edited).not.toEqual(id);
  expect((await get()).gallery.items[1].id).toBe(id);
  for (const op of ["remove", "restore"]) {
    const r = await request.post(BACKEND + "/api/media/" + op, {
      headers: headersForOwner,
      data: { ids: [edited] },
    });
    expect(r.ok(), await r.text()).toBeTruthy();
  }
  await page.getByRole("button", { name: "Media library" }).click();
  await expect(page.getByText("Shirt 2.png")).toBeVisible();
  for (const width of [1440, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width + 1);
  }
  await page.screenshot({ path: "../docs/media-library-mobile.png" });
  if (process.env.E2E_MEDIA_SHOP) {
    const headers = authHeaders(business);
    const base = BACKEND + "/api/businesses/" + business.businessId;
    runE2ESql(
      "UPDATE subscription_plans SET features=features||'{\"hostedStorefront\":true}'::jsonb WHERE slug='free-trial'",
    );
    expect(
      (
        await request.patch(base + "/mode", {
          headers,
          data: { mode: "omnichannel" },
        })
      ).ok(),
    ).toBeTruthy();
    const create = await request.post(base + "/storefronts", {
      headers,
      data: {
        name: "Gallery test",
        themeId: "cornerstone-general",
        subdomain: process.env.STOREFRONT_DEV_SUBDOMAIN,
      },
    });
    expect(create.ok(), await create.text()).toBeTruthy();
    const sf = base + "/storefronts/" + (await create.json()).data.id;
    expect(
      (
        await request.put(sf + "/products/" + productId, {
          headers,
          data: { published: true },
        })
      ).ok(),
    ).toBeTruthy();
    const publish = await request.post(sf + "/publish", { headers });
    expect(publish.ok(), await publish.text()).toBeTruthy();
    await page.setViewportSize({ width: 1280, height: 900 });
    page.on("dialog", (dialog) => dialog.accept());
    await page.goto(process.env.E2E_MEDIA_SHOP + "/products/" + productId);
    const main = page.getByRole("button", { name: "View fullscreen" });
    await expect(main).toBeVisible({ timeout: 20000 });
    await expect(main.locator("img")).toHaveJSProperty("complete", true);
    expect(
      await main
        .locator("img")
        .evaluate((i) => (i as HTMLImageElement).naturalWidth),
    ).toBeGreaterThan(0);
    await page.screenshot({
      path: "../docs/media-storefront.png",
      fullPage: true,
    });
    await page.getByRole("button", { name: "Next image" }).click();
    await expect(
      page.getByText("2 / 6", { exact: true }).first(),
    ).toBeVisible();
    await main.click();
    await page.getByRole("button", { name: "Zoom in" }).click();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Escape");
    await expect(
      page.getByText("3 / 6", { exact: true }).first(),
    ).toBeVisible();
  }
});
