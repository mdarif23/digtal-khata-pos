import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { authHeaders, BACKEND, injectSession, seedBusiness, seedProduct } from "./helpers";

test("approves, picks, dispatches and receives branch stock through the POS", async ({ page, request }, testInfo) => {
  const business = await seedBusiness(request);
  const headers = authHeaders(business);
  const product = await seedProduct(request, business, "Branch transfer notebook · বাংলা", 12);
  const locations = await request.get(`${BACKEND}/api/locations`, { headers });
  expect(locations.ok()).toBeTruthy();
  const { data: branches } = await locations.json();
  const source = (branches as { id: number; isDefault: boolean }[]).find((branch) => branch.isDefault);
  expect(source).toBeDefined();
  const location = await request.post(`${BACKEND}/api/locations`, { headers, data: { name: "Transfer test branch" } });
  expect(location.status()).toBe(201);
  const { data: destination } = await location.json();
  const draft = await request.post(`${BACKEND}/api/stock-transfers`, { headers, data: {
    fromLocationId: source!.id, toLocationId: destination.id, items: [{ variantId: product.variantId, quantity: 4 }],
  } });
  expect(draft.status()).toBe(201);
  const { data: transfer } = await draft.json();

  await injectSession(page.context(), business);
  await page.goto("/transfers");
  await page.getByRole("row", { name: new RegExp(transfer.transferNumber) }).getByRole("button", { name: "View" }).click();
  const dialog = page.getByRole("dialog").filter({ hasText: transfer.transferNumber });
  await dialog.getByRole("button", { name: "Approve and reserve" }).click();
  await dialog.getByRole("region", { name: "Dispatch stock" }).getByRole("spinbutton").first().fill("2");
  await dialog.getByRole("button", { name: "Confirm pick" }).click();
  await expect(dialog.getByRole("button", { name: "Download packing list", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Dispatch shipment" }).click();
  await expect(dialog.getByText("Shipment to receive")).toBeVisible();
  await dialog.getByRole("button", { name: "Receive", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Receive", exact: true })).toHaveCount(0);

  const confirmed = await request.get(`${BACKEND}/api/stock-transfers/${transfer.id}`, { headers });
  expect(confirmed.ok()).toBeTruthy();
  const { data } = await confirmed.json();
  expect(data.items[0]).toMatchObject({ quantityReserved: 2, quantityShipped: 2, quantityReceived: 2 });
  expect(data.shipments[0].pickManifest.items[0].batches[0].quantity).toBe(2);
  expect(data.shipments[0].lines[0].outstanding).toBe(0);

  const finalDispatch = await request.post(`${BACKEND}/api/stock-transfers/${transfer.id}/ship`, { headers, data: {} });
  expect(finalDispatch.ok()).toBeTruthy();
  const { data: dispatched } = await finalDispatch.json();
  const itemId = dispatched.items[0].id;
  const shortage = await request.post(`${BACKEND}/api/stock-transfers/${transfer.id}/receive`, { headers, data: {
    shipmentId: dispatched.shipments.at(-1).id, items: [{ itemId, quantity: 1 }],
    forceComplete: true, reasons: { [itemId]: "One notebook missing at arrival" },
  } });
  expect(shortage.ok()).toBeTruthy();
  await page.keyboard.press("Escape");
  await page.getByRole("row", { name: new RegExp(transfer.transferNumber) }).getByRole("button", { name: "View" }).click();
  await dialog.getByText("Transfer documents", { exact: true }).click();
  const document = dialog.getByRole("combobox", { name: "Document", exact: true });
  const firstShipment = data.shipments[0].id;
  for (const [value, filename] of [
    ["request", "request.pdf"], ["order", "order.pdf"],
    [`pick-${firstShipment}`, "picking-list.pdf"], [`pack-${firstShipment}`, "packing-list.pdf"],
    [`dispatch-${firstShipment}`, "dispatch-note.pdf"],
    [`receipt-${data.receipts[0].id}`, "receiving-note.pdf"], ["discrepancies", "discrepancy.pdf"],
    ["completion", "completion.pdf"],
  ] as const) {
    await document.selectOption(value);
    const downloadPromise = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "Download PDF" }).click();
    const download = await downloadPromise;
    const file = testInfo.outputPath(filename);
    await download.saveAs(file);
    expect((await readFile(file)).subarray(0, 5).toString()).toBe("%PDF-");
  }
  await page.keyboard.press("Escape");
  await page.getByText("Transfer performance", { exact: true }).click();
  await page.getByRole("button", { name: "Run report" }).click();
  await expect(page.getByText("Base units accepted", { exact: true })).toBeVisible();
  await expect(page.getByRole("table", { name: "Routes" }).getByRole("row", { name: /Transfer test branch/ })).toBeVisible();
});
