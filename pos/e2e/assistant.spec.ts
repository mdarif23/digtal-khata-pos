import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { authHeaders, BACKEND, createSaleViaApi, injectSession, seedBusiness, seedProduct, type E2EBusiness } from "./helpers";
import { runE2ESql } from "./global-setup";

test.skip(process.env.AI_ASSISTANT_MOCK_ENABLED !== "1", "The mock assistant pilot is disabled.");
test.setTimeout(150_000);

async function seedAssistantBusiness(request: APIRequestContext) {
  const owner = await seedBusiness(request);
  if (!Number.isSafeInteger(owner.businessId) || owner.businessId <= 0) throw new Error("Invalid assistant test tenant.");
  runE2ESql(`WITH assistant_plan AS (
    INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active, features)
    VALUES ('Assistant browser fixtures','assistant-browser-fixtures','monthly',0,'BDT',true,
      '{"aiAssistant":true,"advancedReports":true,"multiLocation":true,"exports":true}'::jsonb)
    ON CONFLICT (slug) DO UPDATE SET features=excluded.features, is_active=true RETURNING id
  ) UPDATE subscriptions SET plan_id=(SELECT id FROM assistant_plan) WHERE business_id=${owner.businessId};`);
  return owner;
}

async function addLocation(request: APIRequestContext, owner: E2EBusiness) {
  const response = await request.post(`${BACKEND}/api/locations`, { headers: authHeaders(owner), data: { name: "East Branch" } });
  expect(response.status()).toBe(201);
  return (await response.json()).data.id as number;
}

test("asks scoped questions, verifies report evidence and usage, reloads history, and manages the chat", async ({ page, request }, testInfo) => {
  const owner = await seedAssistantBusiness(request);
  await addLocation(request, owner);
  const { variantId } = await seedProduct(request, owner, "Assistant fixture");
  await createSaleViaApi(request, owner, { variantId, customerId: null, payments: [{ method: "cash", amount: 100 }] });

  await injectSession(page.context(), owner);
  await page.goto("/ai-assistant", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Business Assistant" })).toBeVisible({ timeout: 60_000 });
  const usage = page.getByRole("region", { name: "Monthly assistant usage" });
  await expect(usage.getByText("0 / 500", { exact: true })).toBeVisible();

  const scope = page.getByLabel("Location scope");
  const composer = page.getByRole("textbox", { name: "Question" });
  const log = page.getByRole("log", { name: "Conversation" });
  await scope.selectOption("locations");
  await page.getByRole("checkbox", { name: "East Branch" }).check();
  await page.getByRole("button", { name: "How much did I sell today?" }).click();
  await expect(composer).toHaveValue("How much did I sell today?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(log.getByText(/Net invoice sales — BDT 0\.00/)).toBeVisible();
  await expect(usage.getByText("1 / 500", { exact: true })).toBeVisible();
  await log.getByText("Report evidence", { exact: true }).click();
  await expect(log.getByRole("link", { name: "Sales Summary" })).toHaveAttribute("href", "/reports?tab=sales-summary");
  await expect(log.getByText("East Branch", { exact: true })).toHaveCount(2);
  const chatUrl = page.url();
  await log.getByRole("link", { name: "Sales Summary" }).click();
  await expect(page).toHaveURL(/\/reports\?tab=sales-summary$/);
  await page.goBack();
  await expect(page).toHaveURL(chatUrl);

  await scope.selectOption("current");
  await composer.fill("আজকের বিক্রি কত?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(log.getByText(/নিট ইনভয়েস বিক্রি.*BDT 100\.00/)).toBeVisible();
  await expect(usage.getByText("2 / 500", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Rename chat" }).click();
  await page.getByLabel("Chat title").fill("Daily sales review");
  await page.getByRole("button", { name: "Save title" }).click();
  await expect(page.getByRole("heading", { name: "Daily sales review" })).toBeVisible();

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(log.getByText("আজকের বিক্রি কত?", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Daily sales review" })).toBeVisible();
  await expect(usage.getByText("2 / 500", { exact: true })).toBeVisible();
  await expect(composer).toBeInViewport({ ratio: 0.5 });
  const desktop = testInfo.outputPath("assistant-desktop.png");
  await page.screenshot({ path: desktop });
  await testInfo.attach("assistant desktop", { path: desktop, contentType: "image/png" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Chat history", exact: true }).click();
  const history = page.getByRole("complementary", { name: "Chat history" });
  await history.getByRole("textbox", { name: "Search chats" }).fill("daily sales");
  await history.getByRole("button", { name: /Daily sales review/ }).click();
  await expect(page).toHaveURL(chatUrl);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await expect(composer).toBeInViewport({ ratio: 0.5 });
  const mobile = testInfo.outputPath("assistant-mobile.png");
  await page.screenshot({ path: mobile });
  await testInfo.attach("assistant mobile", { path: mobile, contentType: "image/png" });

  await page.route("**/api/ai/ask", async (route) => {
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await route.abort().catch(() => undefined);
  }, { times: 1 });
  await composer.fill("Compare today's sales");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Response stopped.")).toBeVisible();
  await expect(composer).toHaveValue("Compare today's sales");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(usage.getByText("3 / 500", { exact: true })).toBeVisible();
  await expect(log.getByRole("figure", { name: "Net invoice sales comparison" })).toBeVisible();
  const explanation = log.getByRole("region", { name: "Evidence-backed analysis" });
  await expect(explanation.getByText(/Invoice totals contributed/)).toBeVisible();
  await expect(explanation.getByRole("link", { name: /Current · Invoice total · BDT 100\.00/ })).toBeVisible();

  await page.getByRole("button", { name: "Delete chat", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete chat", exact: true }).click();
  await expect(page.getByRole("heading", { name: "New chat" })).toBeVisible();
  const id = new URL(chatUrl).searchParams.get("chat");
  expect((await request.get(`${BACKEND}/api/ai/conversations/${id}`, { headers: authHeaders(owner) })).status()).toBe(404);
});

test("keeps history private and rechecks historical report and location access", async ({ request }) => {
  const owner = await seedAssistantBusiness(request);
  const other = await seedAssistantBusiness(request);
  const secondLocation = await addLocation(request, owner);
  const role = await request.post(`${BACKEND}/api/roles`, { headers: authHeaders(owner),
    data: { name: "Assistant sales reader", permissionKeys: ["ai.assistant.use", "reports.sales.view"] } });
  expect(role.status()).toBe(201);
  const roleId = (await role.json()).data.id;
  const email = `assistant-${randomUUID()}@example.test`;
  const staff = await request.post(`${BACKEND}/api/users`, { headers: authHeaders(owner),
    data: { fullName: "Assistant staff", email, password: owner.password, roleIds: [roleId], locationIds: [owner.locationId, secondLocation] } });
  expect(staff.status()).toBe(201);
  const staffId = (await staff.json()).data.userId;
  const login = await request.post(`${BACKEND}/api/auth/login`, { data: { email, password: owner.password } });
  expect(login.status()).toBe(200);
  const staffHeaders = { ...authHeaders(owner), Authorization: `Bearer ${(await login.json()).accessToken}` };
  const created = await request.post(`${BACKEND}/api/ai/conversations`, { headers: staffHeaders, data: { title: "Staff sales" } });
  expect(created.status(), await created.text()).toBe(201);
  const conversationId = (await created.json()).data.id;
  const chatUrl = `${BACKEND}/api/ai/conversations/${conversationId}`;
  for (const locationId of [owner.locationId, secondLocation]) {
    expect((await request.post(`${BACKEND}/api/ai/ask`, { headers: staffHeaders,
      data: { conversationId, requestId: randomUUID(), question: "Sales today", scope: { kind: "locations", ids: [locationId] } } })).status()).toBe(200);
  }
  expect((await request.get(chatUrl, { headers: staffHeaders })).status()).toBe(200);
  expect((await request.get(chatUrl, { headers: authHeaders(owner) })).status()).toBe(404);
  expect((await request.get(chatUrl, { headers: authHeaders(other) })).status()).toBe(404);

  expect((await request.patch(`${BACKEND}/api/users/${staffId}`, { headers: authHeaders(owner),
    data: { roleIds: [roleId], locationIds: [secondLocation] } })).status()).toBe(200);
  const locationLimited = (await (await request.get(chatUrl, { headers: staffHeaders })).json()).data.turns;
  expect(locationLimited.map((turn: { restricted: boolean }) => turn.restricted)).toEqual([false, true]);
  expect(Object.keys(locationLimited[1]).sort()).toEqual(["createdAt", "id", "restricted"]);

  expect((await request.patch(`${BACKEND}/api/roles/${roleId}`, { headers: authHeaders(owner),
    data: { permissionKeys: ["ai.assistant.use"] } })).status()).toBe(200);
  const reportLimited = (await (await request.get(chatUrl, { headers: staffHeaders })).json()).data.turns;
  expect(reportLimited.map((turn: { restricted: boolean }) => turn.restricted)).toEqual([true, true]);
  expect((await request.delete(chatUrl, { headers: staffHeaders })).status()).toBe(204);
});

test("opens contextual help, downloads evidence, generates a review, and confirms a draft", async ({ page, request }) => {
  const owner = await seedAssistantBusiness(request);
  const { variantId } = await seedProduct(request, owner, "Assistant proposal fixture");
  await injectSession(page.context(), owner);
  await page.goto("/reports?tab=sales-summary", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Ask AI", exact: true }).click();
  const composer = page.getByRole("textbox", { name: "Question" });
  await expect(composer).toHaveValue("Why did sales change this month?", { timeout: 60_000 });
  const send = page.getByRole("button", { name: "Send", exact: true });
  await composer.fill("How do I transfer stock?");
  await send.click();
  await expect(page.getByRole("link", { name: "Open in ezPos" })).toHaveAttribute("href", "/transfers");
  await composer.fill("Build a report on sales today");
  await send.click();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  expect((await downloaded).suggestedFilename()).toBe("ezpos-assistant-report.csv");

  await page.getByRole("button", { name: "Business reviews" }).click();
  const review = page.getByRole("dialog", { name: "Business reviews" });
  await review.getByRole("button", { name: "Generate review" }).click();
  await expect(review.getByRole("region", { name: "Evidence-backed analysis" })).toBeVisible();
  await review.getByRole("checkbox", { name: "Enable in-app delivery" }).check();
  await review.getByRole("button", { name: "Save delivery preferences" }).click();
  await expect(review.getByText("Delivery preferences saved.")).toBeVisible();
  await review.getByRole("button", { name: "Close" }).click();

  await composer.fill("Prepare a draft price change");
  await send.click();
  await page.getByRole("button", { name: "Prepare draft" }).click();
  const draft = page.getByRole("dialog", { name: "Assistant drafts" });
  await expect(draft.getByLabel("Draft type")).toHaveValue("price");
  await draft.getByLabel("Variant ID").fill(String(variantId));
  await draft.getByLabel("Proposed price").fill("125.00");
  await draft.getByRole("button", { name: "Preview draft" }).click();
  await expect(draft.getByText(/BDT 125\.00 proposed/)).toBeVisible();
  await expect(draft.getByText("No saved drafts.")).toBeVisible();
  await draft.getByRole("button", { name: "Confirm and save draft" }).click();
  await expect(draft.getByText("Draft saved.")).toBeVisible();
  await expect(draft.getByText(/^Price change proposal ·/)).toBeVisible();
});
