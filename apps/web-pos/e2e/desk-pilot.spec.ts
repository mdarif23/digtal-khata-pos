import { expect, test, _electron } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";
import { runE2ESql } from "./global-setup";

// The stream URL includes a display token. Keep it out of failure traces.
test.use({ trace: "off" });

test("Windows retries a request once and shares only a transient total with its paired web display", async ({ request, page: display }) => {
  test.skip(!process.env.EZPOS_PILOT_EXE || [
    "EZPOS_NATIVE_ENROLLMENT", "EZPOS_WINDOWS_PILOT", "EZPOS_NATIVE_CASH",
  ].some(key => process.env[key] !== "true"), "Requires the packaged register and native-displays-pilot.sql");
  test.setTimeout(100_000);
  const shop = await seedBusiness(request);
  const b = shop.businessId;
  const product = "Private basket " + Date.now();
  const { variantId } = await seedProduct(request, shop, product);
  const post = async (path: string, data: unknown) => {
    const res = await request.post(BACKEND + "/api/" + path, { data, headers: authHeaders(shop) });
    expect(res.ok(), path + " HTTP " + res.status()).toBeTruthy();
    return (await res.json()).data;
  };
  const terminal = await post("terminals", { name: "Desk counter" });
  await post("registers", { name: "Desk drawer" });
  const { code } = await post("devices/issue", { kind: "station", terminalId: terminal.id, confirmed: true });
  runE2ESql(`INSERT INTO notifications (business_id, kind, title, payload) VALUES
    (${b}, 'low_stock', 'Desk stock warning', jsonb_build_object('locationId', ${shop.locationId})),
    (${b}, 'low_stock', 'Other branch warning', jsonb_build_object('locationId', 0));`);

  const dir = mkdtempSync(join(tmpdir(), "ezpos-desk-"));
  const app = await _electron.launch({
    executablePath: process.env.EZPOS_PILOT_EXE!, args: ["--user-data-dir=" + dir], timeout: 20000,
  });
  try {
    const page = await app.firstWindow();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await expect(page.getByText(/Local storage ready/)).toBeVisible({ timeout: 25000 });
    for (const [key, value] of Object.entries({
      origin: BACKEND, businessId: b, locationId: shop.locationId, terminalId: terminal.id, code,
      email: shop.email, password: shop.password,
    })) await page.locator('input[name="' + key + '"]').fill(String(value));
    await page.locator('input[type="checkbox"]').check();
    await page.locator('button[type="submit"]').click();
    await button("Register").click({ timeout: 18000 });
    await button("Open shift").click();
    await page.getByLabel("Opening cash").fill("100");
    await button("Confirm open shift").click();
    await button("Done").click();
    await expect(button("Close shift")).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const priced = page.waitForResponse(res => res.url().endsWith("/sales/quote") && res.ok());
    await page.getByText(product, { exact: true }).first().click();
    await priced;
    await button("Requests and displays").click();
    const desk = page.getByRole("dialog", { name: "Requests and displays" });
    const action = (name: string) => desk.getByRole("button", { name, exact: true });
    await expect(desk.getByText("Desk stock warning")).toBeVisible();
    await expect(desk.getByText("Other branch warning")).toHaveCount(0);
    await action("Mark read · Desk stock warning").click();
    await expect(desk.getByText("Desk stock warning")).toHaveCount(0);

    await desk.getByLabel("Requested product").fill("Missing spice");
    await desk.getByLabel("Requested units").fill("৩");
    // Simulate a lost acknowledgement after the server committed the request.
    await app.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const res = await send(...args);
        if (res.ok && res.url.endsWith("/auth/device/desk") &&
            JSON.parse(String(args[1]?.body)).action === "request") {
          await res.json();
          globalThis.fetch = send;
          return Response.json({ message: "Interrupted" }, { status: 503 });
        }
        return res;
      };
    });
    await action("Save request").click();
    await expect(desk.getByRole("alert")).toContainText("Refresh before retrying");
    await action("Refresh").click();
    await expect(desk.getByLabel("Requested product")).toHaveValue("Missing spice");
    await action("Save request").click();
    await expect(desk.getByText("Request saved. Stock is unchanged.")).toBeVisible();
    await expect(desk.getByLabel("Requested product")).toHaveValue("");
    runE2ESql(`DO $$ BEGIN IF
      (SELECT count(*) FROM product_demand_requests WHERE business_id=${b}) <> 1 OR
      NOT EXISTS (SELECT FROM product_demand_requests r JOIN product_demands d ON d.id=r.demand_id
        WHERE r.business_id=${b} AND r.location_id=${shop.locationId} AND r.client_token IS NOT NULL
          AND r.quantity=3 AND d.name='Missing spice' AND d.request_count=1 AND d.total_requested_quantity=3) OR
      (SELECT quantity FROM inventory_stock WHERE business_id=${b} AND variant_id=${variantId}) IS DISTINCT FROM 10
      THEN RAISE EXCEPTION 'Check request replay, branch, quantity and unchanged stock'; END IF; END $$;`);

    await action("Pair display").click();
    const pairing = desk.getByRole("status").filter({ hasText: /^[A-Z0-9]{8}$/ });
    await expect(pairing).toBeVisible();
    // Inspect the actual SSE frame as well as the rendered page. Hidden customer
    // or item fields in an otherwise correct-looking display are a failure.
    const network = await display.context().newCDPSession(display);
    const frames: unknown[] = [];
    await network.send("Network.enable");
    network.on("Network.eventSourceMessageReceived", ({ data }) => {
      const event = JSON.parse(data);
      if (event.type === "payload") frames.push(event.payload);
    });
    await display.goto("/cfd");
    const pairButton = display.getByRole("button", { name: "Pair this screen" });
    await display.locator('input[maxlength="8"]').fill(await pairing.innerText());
    await display.getByPlaceholder("Display name (optional)").fill("Window desk");
    const claim = display.waitForResponse(res => res.url().endsWith("/api/cfd/claim") && res.request().method() === "POST");
    await pairButton.click();
    expect((await claim).status()).toBe(200);
    await expect(display.getByText("Connected", { exact: true })).toBeVisible();
    await action("Refresh").click();
    await expect(desk.getByText("Window desk · Online")).toBeVisible();
    const show = action("Show total 100.00 · Window desk");
    await show.click();
    await expect(desk.getByText("Total sent for 30 seconds.")).toBeVisible();
    await expect(display.getByText("৳100.00", { exact: true })).toBeVisible();
    await expect(display.getByRole("row")).toHaveCount(0);
    await expect(display.locator("body")).not.toContainText(product);
    const totalOnly = {
      status: "cart", transient: true, businessName: "", logoUrl: null, idleMessage: null, promoMessage: null,
      items: [], discountTotal: 0, vatTotal: 0, grandTotal: 100, paidTotal: 0, dueTotal: 0,
    };
    await expect.poll(() => frames).toEqual([totalOnly]);
    // A new connection must never receive the last total as a saved snapshot.
    await display.reload();
    await expect(display.getByText("Connected", { exact: true })).toBeVisible();
    await expect(display.getByRole("heading", { name: "Welcome" })).toBeVisible();
    await show.click();
    await expect(display.getByText("৳100.00", { exact: true })).toBeVisible();
    await action("Clear display · Window desk").click();
    await expect(desk.getByText("Display cleared.")).toBeVisible();
    await expect(display.getByRole("heading", { name: "Welcome" })).toBeVisible();
    await expect.poll(() => frames).toEqual([totalOnly, totalOnly, { ...totalOnly, status: "idle", grandTotal: 0 }]);
    await action("Unpair · Window desk").click();
    await action("Confirm unpair · Window desk").click();
    await expect(desk.getByText("Display unpaired.")).toBeVisible();
    await expect(show).toHaveCount(0);
    await expect(pairButton).toBeVisible({ timeout: 15000 });
    runE2ESql(`DO $$ BEGIN IF NOT EXISTS (
      SELECT FROM native_display_bindings n JOIN cfd_displays d ON d.id=n.display_id AND d.business_id=n.business_id
      WHERE n.business_id=${b} AND n.location_id=${shop.locationId} AND n.terminal_id=${terminal.id}
        AND d.status='revoked' AND d.last_payload IS NULL)
      THEN RAISE EXCEPTION 'Check revoked display binding and privacy'; END IF; END $$;`);
  } finally {
    await app.close();
  }
});
