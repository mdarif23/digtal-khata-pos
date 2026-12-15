import { expect, test } from "@playwright/test";
import { injectSession, seedBusiness } from "./helpers";

test("opens and reviews an investigation through the POS", async ({ request, context, page }) => {
  const business = await seedBusiness(request);
  await injectSession(context, business);
  const title = `Register discrepancy ${Date.now()}`;
  await page.goto("/loss-prevention");
  await expect(page.getByRole("heading", { name: "Loss prevention dashboard" })).toBeVisible();
  await page.getByRole("button", { name: "Open case" }).click();
  await page.getByLabel("Case title").fill(title);
  await page.getByLabel("Incident date").fill("2026-12-10");
  await page.getByLabel("Description").fill("Recorded till variance requiring a review.");
  await page.getByLabel("Potential exposure (estimate)", { exact: true }).fill("100.50");
  await page.getByRole("button", { name: "Create case" }).click();
  await expect(page.getByRole("heading", { name: new RegExp(title) })).toBeVisible();
  await page.getByLabel("Case action").selectOption("review");
  await page.getByLabel("Reason or note").fill("Recount and compare the settlement records.");
  await page.getByRole("button", { name: "Save review" }).click();
  await expect(page.getByText("Under review · Normal priority")).toBeVisible();

  if (process.env.PHASE8_BROWSER_S3 === "1") {
    const fileName = "phase8-browser-evidence.pdf";
    const buffer = Buffer.from("%PDF-1.7\nBrowser evidence fixture\n");
    await page.getByLabel("Add evidence file").setInputFiles({ name: fileName, mimeType: "application/pdf", buffer });
    await page.getByRole("button", { name: "Upload privately" }).click();
    await expect(page.getByText("Evidence registered.")).toBeVisible();
    await expect(page.getByText(fileName, { exact: true })).toBeVisible();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    const completed = await download;
    expect(completed.suggestedFilename()).toBe(fileName);
    const stream = await completed.createReadStream();
    expect(stream).not.toBeNull();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(buffer);
  }

  await page.getByRole("link", { name: "Case dashboard" }).click();
  await expect(page.getByRole("link", { name: new RegExp(title) })).toBeVisible();
});
