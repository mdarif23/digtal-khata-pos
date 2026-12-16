import { test, expect, _electron } from "@playwright/test";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

test("Windows claims a phone basket and receives each acknowledged scan once", async ({
  request,
}) => {
  test.skip(
    !process.env.EZPOS_PILOT_EXE ||
      process.env.EZPOS_ANDROID_HANDOFF !== "true" ||
      process.env.EZPOS_ANDROID_SCANNER !== "true",
    "Installed counter pilot only",
  );
  test.setTimeout(75000);
  const shop = await seedBusiness(request);
  const product = await seedProduct(request, shop, "Counter tea");
  const barcode = "tea-" + randomUUID();
  runE2ESql(
    `UPDATE product_variants SET barcode='${barcode}' WHERE id=${product.variantId} AND business_id=${shop.businessId}`,
  );
  const post = async (path: string, data: unknown, bearer?: string) => {
    const res = await request.post(BACKEND + "/api/" + path, {
      data,
      headers: bearer
        ? { Authorization: "Bearer " + bearer }
        : authHeaders(shop),
    });
    expect(res.ok(), path + " HTTP " + res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const terminal = await post("terminals", { name: "Windows counter" });
  const drawer = await post("registers", { name: "Counter till" });
  const claim = await post("devices/issue", {
    kind: "station",
    terminalId: terminal.id,
    confirmed: true,
  });
  const phone = await post("terminals", { name: "Floor assistant" });
  const approval = await post("devices/issue", {
    kind: "station",
    terminalId: phone.id,
    confirmed: true,
  });
  const token = (
    await post("auth/device/login", {
      platform: "android",
      installationKey: randomBytes(32).toString("base64url"),
      installationId: randomUUID(),
      terminalId: phone.id,
      code: approval.code,
      businessId: shop.businessId,
      locationId: shop.locationId,
      email: shop.email,
      password: shop.password,
    })
  ).accessToken;
  const send = (body: unknown) =>
    post("auth/device/android/assist", body, token);
  const id = randomUUID();
  await send({
    action: "hold",
    id,
    items: [
      { variantId: product.variantId, uomConversionId: null, quantity: 2 },
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), "ezpos-counter-"));
  const app = await _electron.launch({
    executablePath: process.env.EZPOS_PILOT_EXE!,
    args: ["--user-data-dir=" + dir],
    timeout: 20000,
  });
  const page = await app.firstWindow();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  try {
    await expect(page.getByText(/Local storage ready/)).toBeVisible({ timeout: 25000 });
    for (const [key, value] of Object.entries({
      origin: BACKEND,
      businessId: shop.businessId,
      locationId: shop.locationId,
      terminalId: terminal.id,
      code: claim.code,
      email: shop.email,
      password: shop.password,
    }))
      await page.locator('input[name="' + key + '"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await expect(button("Phone baskets")).toBeVisible({ timeout: 18000 });
    // Hold the shift response in the disposable Electron process. A price
    // lookup must neither return 425 nor release the existing write lock.
    await app.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const response = await send(...args);
        if (response.url.endsWith("/open") && response.status === 201) {
          await new Promise<void>((resolve) => {
            (globalThis as any).finishShift = resolve;
          });
          globalThis.fetch = send;
        }
        return response;
      };
    });
    const opening = page.evaluate(
      async (id) =>
        (
          await fetch("/api/registers/" + id + "/open", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ openingCash: 0 }),
          })
        ).status,
      drawer.id,
    );
    try {
      await expect
        .poll(() => app.evaluate(() => typeof (globalThis as any).finishShift))
        .toBe("function");
      const during = await page.evaluate(async (variantId) => {
        const post = async (path: string, body: unknown) =>
          (
            await fetch("/api/" + path, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            })
          ).status;
        const quote = await post("sales/quote", {
          items: [
            { variantId, quantity: 1, discount: null, uomConversionId: null },
          ],
          cartDiscount: null,
          vatPercent: 0,
          customerId: null,
          charges: [],
        });
        const write = await post("auth/device/register/assist", {
          action: "invite",
        });
        return { quote, write };
      }, product.variantId);
      expect(during).toEqual({ quote: 200, write: 425 });
    } finally {
      await app.evaluate(() => (globalThis as any).finishShift?.());
      expect(await opening).toBe(201);
    }
    await button("Phone baskets").click();
    await expect(
      page.getByText("Held basket · " + id.slice(0, 8)),
    ).toBeVisible();
    await button("Claim basket").click();
    await button("Get fresh quote").click();
    await expect(page.getByText("Total 200.00", { exact: true })).toBeVisible();
    await button("Exact cash").click();
    const paid = page.waitForResponse(
      (res) => res.url().endsWith("/api/sales"),
      { timeout: 12000 },
    );
    await button("Confirm counter payment").click();
    const result = await paid;
    expect(result.status(), (await result.json()).message).toBe(201);
    expect(
      await page.evaluate(() => window.ezposDesktop!.pending()),
    ).toBeNull();
    await page.reload();
    await button("Phone baskets").click();
    await expect(page.getByText(/No open baskets/)).toBeVisible();
    const issued = page.waitForResponse(
      async (res) =>
        res.url().endsWith("/register/assist") &&
        !!(await res.json()).data?.code,
    );
    await button("Pair phone scanner").click();
    await expect(page.getByAltText("Pair this counter")).toBeVisible();
    const code = (await (await issued).json()).data.code;
    const link = await send({ action: "pair", code });
    expect(link.terminal).toBe(terminal.id);
    const event = { action: "scan", event: randomUUID(), id: link.id, barcode };
    expect(await send(event)).toEqual(await send(event));
    await expect(
      page.getByRole("dialog").getByText("× 1", { exact: true }),
    ).toBeVisible({ timeout: 8000 });
    await button("Get fresh quote").click();
    await expect(page.getByText("Total 100.00", { exact: true })).toBeVisible();
    await button("Exact cash").click();
    const scanned = page.waitForResponse(
      (res) => res.url().endsWith("/api/sales"),
      { timeout: 12000 },
    );
    await button("Confirm counter payment").click();
    expect((await scanned).status()).toBe(201);
    runE2ESql(`DO $$ BEGIN IF (SELECT count(*) FROM counter_baskets WHERE state='paid' AND business_id=${shop.businessId} AND receiver_terminal=${terminal.id})<>2
     THEN RAISE EXCEPTION 'Both receipts must belong to Windows'; END IF; END $$;`);
  } finally {
    await app.close();
  }
});
