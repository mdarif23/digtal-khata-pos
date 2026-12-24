import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { BACKEND, injectSession, seedBusiness } from "./helpers";

test("an owner can revoke one installed session and keep using the web POS", async ({ page, request }) => {
  test.skip(process.env.EZPOS_NATIVE_ENROLLMENT !== "true", "Use the isolated installed sign-in profile.");
  const shop = await seedBusiness(request);
  const login = await request.post(BACKEND + "/api/auth/device/login", { data: {
    email: shop.email, password: shop.password, platform: "android", terminalId: null,
    businessId: shop.businessId, locationId: shop.locationId,
    installationId: randomUUID(), installationKey: randomBytes(32).toString("base64url"),
  } });
  expect(login.status()).toBe(200);
  const { data } = await login.json();
  const report = () => request.get(BACKEND + "/api/auth/device/report", {
    headers: { Authorization: "Bearer " + data.accessToken },
  });
  expect((await report()).status()).toBe(200);
  await injectSession(page.context(), shop);
  await page.goto("/settings/hardware");
  const review = page.getByRole("button", { name: "Review my installed apps" });
  await review.click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Sign out session #" + data.sessionId }).click();
  await expect(page.getByText("No active installed sessions.")).toBeVisible();
  expect((await report()).status()).toBe(401);
  await page.reload();
  await expect(review).toBeVisible();
});
